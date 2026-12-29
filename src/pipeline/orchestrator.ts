import { AudioPlayer, AudioPlayerStatus, createAudioResource, StreamType } from '@discordjs/voice';
import { PassThrough } from 'stream';
import OpenAI from 'openai';
import { ToneType } from './audio';
import { RealtimeSession, RealtimeConfig, RealtimeTool, FunctionCallEvent, convert24kMonoTo48kStereo } from './realtime';
import { retrieveContext, formatResultsForModel } from '../knowledge/retriever';
import { searchLiveInfo } from '../knowledge/live-search';
import { createClient } from '@supabase/supabase-js';
import { log, timer } from '../utils/logger';
import { recordQuery } from '../utils/usage';
import type { Config } from '../utils/config';

const SUMMARY_TOKEN_THRESHOLD = 15_000;
const KEEP_LAST_ITEMS = 4;

/**
 * State machine:
 *   idle → connecting (wake word detected)
 *   connecting → active (WS connected, audio streaming)
 *   active → speaking (first response audio chunk)
 *   speaking → active (response done, or user barge-in)
 *   active → idle (idle timeout — 3s after playback drains, configurable)
 *   any → idle (error, user left, another user wake-word)
 *
 * The API handles turn detection and response creation via server_vad
 * (or semantic_vad via env var) with create_response: true. We keep audio
 * flowing, manage local playback, and send truncation events on barge-in.
 */
export type PipelineState = 'idle' | 'connecting' | 'active' | 'speaking';

const MAX_QUEUE_DEPTH = 3;
const STALE_THRESHOLD_MS = 60_000;

/** Minimum RMS energy in a PCM16 chunk to count as speech for barge-in. */
const BARGEIN_ENERGY_THRESHOLD = 600;

/**
 * 10ms of 24kHz mono PCM16 silence (240 samples * 2 bytes = 480 bytes).
 * Sent to the API when the user stops speaking so server_vad sees the
 * silence it needs to fire speech_stopped. Discord only sends opus packets
 * during voice activity, so without this the VAD hangs forever.
 */
const SILENCE_CHUNK = Buffer.alloc(480);
const SILENCE_PAD_INTERVAL_MS = 20;
const SILENCE_PAD_DELAY_MS = 80;

function pcmRmsEnergy(buf: Buffer): number {
  let sum = 0;
  const samples = buf.length >> 1;
  for (let i = 0; i < buf.length - 1; i += 2) {
    const s = buf.readInt16LE(i);
    sum += s * s;
  }
  return Math.sqrt(sum / samples);
}

interface QueueEntry {
  userId: string;
  detectedAt: number;
}

export interface OrchestratorDeps {
  config: Config;
  player: AudioPlayer;
  playTone: (type: ToneType) => Promise<void>;
  pauseDetector: (userId: string) => void;
  resumeDetector: (userId: string) => void;
  pauseAllDetectors: () => void;
  resumeAllDetectors: () => void;
}

function getTools(config: Config): RealtimeTool[] {
  const tools: RealtimeTool[] = [];

  if (config.supabase.url && config.supabase.secretKey) {
    tools.push({
      name: 'search_game_knowledge',
      description: 'Search the Marathon game knowledge base for specific details not in your system knowledge — exact weapon stats, specific quest walkthroughs, material farming locations, detailed lore, niche mechanics.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'What to search for in the knowledge base' },
        },
        required: ['query'],
      },
    });
  }

  if (config.tavily.apiKey) {
    tools.push({
      name: 'search_live_info',
      description: 'Search the live web for current/dynamic Marathon information — patch notes, balance changes, meta tier lists, "is X still broken?", recent news, or anything that changes frequently.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'What to search the web for' },
        },
        required: ['query'],
      },
    });
  }

  if (config.supabase.url && config.supabase.secretKey) {
    tools.push({
      name: 'save_correction',
      description: 'Save a verified correction when you searched the knowledge base and found that your previous answer was wrong. Only call this AFTER search_game_knowledge returned data that contradicts what you originally said. Do NOT call this based on user claims alone.',
      parameters: {
        type: 'object',
        properties: {
          wrong_claim: { type: 'string', description: 'What you originally said that was incorrect' },
          verified_answer: { type: 'string', description: 'The correct answer according to the knowledge base' },
          source_query: { type: 'string', description: 'The search query you used to verify' },
        },
        required: ['wrong_claim', 'verified_answer', 'source_query'],
      },
    });
  }

  tools.push({
    name: 'end_conversation',
    description: 'End the current conversation and go silent. Use when the user dismisses you — e.g. "stop talking", "shut up", "go away", "be quiet", "that\'s all", "thanks bye", "we\'re done". After calling this you will not speak again until the user says "Hey Relay".',
    parameters: {
      type: 'object',
      properties: {},
      required: [],
    },
  });

  return tools;
}

export class Orchestrator {
  private state: PipelineState = 'idle';
  private queue: QueueEntry[] = [];
  private deps: OrchestratorDeps;
  private activeUserId: string | null = null;
  private session: RealtimeSession | null = null;
  private responseStream: PassThrough | null = null;
  private audioBuffer: Buffer[] = [];
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private e2eTimer: (() => void) | null = null;
  private streamedChunks = 0;
  private streamedBytes = 0;
  private bargeinTriggered = false;
  private silenceInterval: ReturnType<typeof setInterval> | null = null;
  private lastRealAudioTime = 0;
  private lastForwardAudioTime = 0;
  private playbackDraining = false;
  private isSummarizing = false;
  private transcripts: { role: string; text: string; itemId: string }[] = [];
  /** Bytes of 24kHz mono PCM16 audio written to the playback stream. */
  private responseAudioBytesPlayed = 0;
  private turnToolCalls: string[] = [];
  private turnRateLimited = false;
  private turnInterrupted = false;
  private turnE2eStart = 0;
  private lastUserTranscript = '';
  private lastBotTranscript = '';

  constructor(deps: OrchestratorDeps) {
    this.deps = deps;
  }

  get currentState(): PipelineState {
    return this.state;
  }

  get queueDepth(): number {
    return this.queue.length;
  }

  getStats(): {
    state: PipelineState;
    queueDepth: number;
    activeUserId: string | null;
    sessionConnected: boolean;
    streamedChunks: number;
    tokenUsage: number;
  } {
    return {
      state: this.state,
      queueDepth: this.queue.length,
      activeUserId: this.activeUserId,
      sessionConnected: this.session?.isConnected ?? false,
      streamedChunks: this.streamedChunks,
      tokenUsage: this.session?.tokenUsage ?? 0,
    };
  }


  async handleWakeDetection(userId: string): Promise<void> {
    if (this.state === 'idle') {
      await this.startSession(userId);
    } else if (this.state === 'speaking' && userId !== this.activeUserId) {
      log('orchestrator', `User ${userId} interrupted via wake word during response`);
      this.stopPlayback();
      this.session?.cancelResponse();
      this.closeSession();
      await this.startSession(userId);
    } else if (this.state === 'active' && userId !== this.activeUserId) {
      log('orchestrator', `New user ${userId} taking over active session`);
      this.closeSession();
      await this.startSession(userId);
    } else if (this.queue.length < MAX_QUEUE_DEPTH) {
      this.queue.push({ userId, detectedAt: Date.now() });
      log('orchestrator', `Queued user ${userId} (depth: ${this.queue.length})`);
      this.deps.playTone('queued').catch(() => {});
    } else {
      log('orchestrator', `Queue full, ignoring detection from ${userId}`);
      this.deps.playTone('busy').catch(() => {});
    }
  }

  removeFromQueue(userId: string): void {
    this.queue = this.queue.filter(e => e.userId !== userId);

    if (this.activeUserId === userId && this.state !== 'idle') {
      log('orchestrator', `Active user ${userId} left, aborting`);
      this.abort();
    }
  }

  /**
   * Forward 24kHz mono PCM16 audio from a user.
   * Audio flows continuously to the Realtime API — the API's server_vad
   * handles turn detection. We detect barge-in locally (audio during
   * speaking state) to stop the AudioPlayer.
   */
  forwardAudio(userId: string, chunk: Buffer): void {
    if (userId !== this.activeUserId) return;

    this.lastRealAudioTime = Date.now();

    if (this.state === 'connecting') {
      this.audioBuffer.push(chunk);
      return;
    }

    const playerBusy = this.deps.player.state.status === AudioPlayerStatus.Playing
                    || this.deps.player.state.status === AudioPlayerStatus.Buffering;
    const canBargein = (this.state === 'speaking' || (this.state === 'active' && playerBusy))
                     && !this.bargeinTriggered;

    if (canBargein) {
      const energy = pcmRmsEnergy(chunk);
      if (energy >= BARGEIN_ENERGY_THRESHOLD) {
        this.bargeinTriggered = true;
        log('orchestrator', `Barge-in detected (energy ${energy.toFixed(0)}) — stopping playback`);
        this.truncateAtCurrentPosition();
        this.stopPlayback();
        this.transition('active');
        this.e2eTimer = timer('e2e');
      }
    }

    this.lastForwardAudioTime = Date.now();

    if (this.state === 'active' || this.state === 'speaking') {
      this.resetIdleTimer();
    }

    if (this.session?.isConnected) {
      this.session.sendAudio(chunk);
      this.streamedChunks++;
      this.streamedBytes += chunk.length;
      if (this.streamedChunks % 100 === 0) {
        log('orchestrator', `Streamed ${this.streamedChunks} chunks (${(this.streamedBytes / 1024).toFixed(1)}KB) to API`);
      }
    }
  }

  destroy(): void {
    this.closeSession();
    this.clearIdleTimer();
    this.responseStream = null;
    this.audioBuffer = [];
    this.queue = [];
    this.state = 'idle';
    this.activeUserId = null;
  }

  // -- Session lifecycle --

  private async startSession(userId: string): Promise<void> {
    this.transition('connecting');
    this.activeUserId = userId;
    this.audioBuffer = [];
    this.streamedChunks = 0;
    this.streamedBytes = 0;
    this.transcripts = [];
    this.isSummarizing = false;
    this.clearIdleTimer();

    log('orchestrator', `Starting session for user ${userId}`);

    this.deps.pauseDetector(userId);
    this.deps.playTone('confirmation').catch(() => {});
    this.e2eTimer = timer('e2e');

    try {
      const tools = getTools(this.deps.config);
      const realtimeConfig: RealtimeConfig = {
        apiKey: this.deps.config.openai.apiKey,
        voice: this.deps.config.openai.realtimeVoice || 'ash',
        tools: tools.length > 0 ? tools : undefined,
        vadType: this.deps.config.vad.type,
        vadEagerness: this.deps.config.vad.eagerness,
      };

      const session = new RealtimeSession(realtimeConfig);
      this.attachSessionListeners(session);

      await session.connect();
      this.session = session;

      if (this.audioBuffer.length > 0) {
        const combined = Buffer.concat(this.audioBuffer);
        this.audioBuffer = [];
        session.sendAudio(combined);
        log('orchestrator', `Flushed ${(combined.length / 1024).toFixed(1)}KB buffered audio`);
      }

      this.transition('active');
      this.resetIdleTimer();
      this.startSilencePadding();
      const vadLabel = this.deps.config.vad.type === 'semantic_vad'
        ? `semantic_vad (eagerness=${this.deps.config.vad.eagerness})`
        : 'server_vad';
      log('orchestrator', `Session active — streaming audio + silence padding, ${vadLabel} listening`);
    } catch (err) {
      log('orchestrator', `Failed to open session: ${err}`);
      this.audioBuffer = [];
      await this.deps.playTone('error');
      this.returnToIdle();
    }
  }

  private attachSessionListeners(session: RealtimeSession): void {
    session.on('speaking', () => {
      if (this.e2eTimer) {
        this.e2eTimer();
        this.e2eTimer = null;
      }
      this.clearIdleTimer();
      log('orchestrator', 'AI speaking');
      this.transition('speaking');
      this.startResponsePlayback();
      this.lastBotTranscript = '';
    });

    session.on('audio', (audioChunk: Buffer) => {
      this.responseAudioBytesPlayed += audioChunk.length;
      const discordPcm = convert24kMonoTo48kStereo(audioChunk);
      if (this.responseStream && !this.responseStream.destroyed) {
        this.responseStream.write(discordPcm);
      }
    });

    session.on('interrupted', () => {
      log('orchestrator', 'VAD detected interruption');
      this.turnInterrupted = true;
      this.emitUsageRecord();
      this.truncateAtCurrentPosition();
      this.stopPlayback();
      this.transition('active');
      this.resetIdleTimer();
      this.turnE2eStart = performance.now();
      this.turnToolCalls = [];
      this.turnRateLimited = false;
      this.turnInterrupted = false;
      this.e2eTimer = timer('e2e');
    });

    session.on('transcript', (text: string) => {
      this.transcripts.push({ role: 'user', text, itemId: '' });
      this.lastUserTranscript = text;
      this.turnE2eStart = performance.now();
      this.turnToolCalls = [];
      this.turnRateLimited = false;
      this.turnInterrupted = false;
    });

    session.on('response_transcript', (text: string) => {
      this.transcripts.push({ role: 'assistant', text, itemId: '' });
      this.lastBotTranscript = text;
    });

    session.on('done', () => {
      log('orchestrator', 'Response complete');
      this.emitUsageRecord();
      this.playbackDraining = true;
      this.transition('active');
      this.finishResponsePlayback();
      this.maybeCompressContext();
    });

    session.on('rate_limited', (waitSec: number) => {
      log('orchestrator', `Rate limited — holding session open for ${waitSec}s retry`);
      this.turnRateLimited = true;
      this.clearIdleTimer();
    });

    session.on('function_call', (call: FunctionCallEvent) => {
      this.clearIdleTimer();
      this.handleFunctionCall(call).catch((err) => {
        log('orchestrator', `Function call error: ${err}`);
      });
    });

    session.on('error', (err: Error) => {
      log('orchestrator', `Session error: ${err.message}`);
      this.deps.playTone('error').catch(() => {});
      this.abort();
    });
  }

  // -- Function call routing --

  private async handleFunctionCall(call: FunctionCallEvent): Promise<void> {
    if (!this.session) return;

    let args: Record<string, any>;
    try {
      args = JSON.parse(call.arguments);
    } catch {
      log('orchestrator', `Invalid function call arguments: ${call.arguments}`);
      this.session.sendToolResult(call.callId, 'Error: invalid arguments');
      return;
    }

    this.turnToolCalls.push(call.name);

    switch (call.name) {
      case 'search_game_knowledge': {
        const query = args.query;
        if (!query) {
          this.session.sendToolResult(call.callId, 'Error: missing query parameter');
          return;
        }

        log('orchestrator', `Knowledge search: "${query}"`);
        const config = this.deps.config;

        if (!config.supabase.url || !config.supabase.secretKey) {
          this.session.sendToolResult(call.callId, 'Knowledge base not configured.');
          return;
        }

        const { results, corrections } = await retrieveContext(query, {
          supabaseUrl: config.supabase.url,
          supabaseKey: config.supabase.secretKey,
          openaiApiKey: config.openai.apiKey,
        });

        const formatted = formatResultsForModel(results, corrections);
        this.session.sendToolResult(call.callId, formatted);
        break;
      }

      case 'search_live_info': {
        const query = args.query;
        if (!query) {
          this.session.sendToolResult(call.callId, 'Error: missing query parameter');
          return;
        }

        log('orchestrator', `Live search: "${query}"`);
        const tavilyKey = this.deps.config.tavily.apiKey;
        if (!tavilyKey) {
          this.session.sendToolResult(call.callId, 'Live search not configured.');
          return;
        }

        const liveResults = await searchLiveInfo(query, tavilyKey);
        this.session.sendToolResult(call.callId, liveResults);
        break;
      }

      case 'save_correction': {
        const { wrong_claim, verified_answer, source_query } = args;
        if (!wrong_claim || !verified_answer || !source_query) {
          this.session.sendToolResult(call.callId, 'Error: missing required parameters');
          return;
        }

        log('orchestrator', `Saving correction: "${wrong_claim}" → "${verified_answer}"`);
        const cfg = this.deps.config;

        if (!cfg.supabase.url || !cfg.supabase.secretKey) {
          this.session.sendToolResult(call.callId, 'Corrections storage not configured.');
          return;
        }

        const sb = createClient(cfg.supabase.url, cfg.supabase.secretKey);
        const { error: insertError } = await sb
          .from('corrections')
          .insert({ wrong_claim, verified_answer, source_query });

        if (insertError) {
          log('orchestrator', `Failed to save correction: ${insertError.message}`);
          this.session.sendToolResult(call.callId, 'Failed to save correction.');
        } else {
          log('orchestrator', 'Correction saved successfully');
          this.session.sendToolResult(call.callId, 'Correction saved. This will be remembered for future sessions.');
        }
        break;
      }

      case 'end_conversation': {
        log('orchestrator', 'Model called end_conversation — dismissing');
        this.stopPlayback();
        this.closeSession();
        this.returnToIdle();
        return;
      }

      default:
        log('orchestrator', `Unknown function: ${call.name}`);
        this.session.sendToolResult(call.callId, `Unknown function: ${call.name}`);
    }
  }

  // -- Usage tracking --

  private emitUsageRecord(): void {
    if (!this.lastUserTranscript && !this.lastBotTranscript) return;

    const e2eMs = this.turnE2eStart > 0
      ? Math.round(performance.now() - this.turnE2eStart)
      : 0;

    recordQuery({
      userId: this.activeUserId || 'unknown',
      userTranscript: this.lastUserTranscript,
      botTranscript: this.lastBotTranscript,
      toolCalls: [...this.turnToolCalls],
      tokensUsed: this.session?.tokenUsage ?? 0,
      e2eMs,
      rateLimited: this.turnRateLimited,
      interrupted: this.turnInterrupted,
      timestamp: Date.now(),
    });

    this.lastUserTranscript = '';
    this.lastBotTranscript = '';
  }

  // -- Context compression --

  private async maybeCompressContext(): Promise<void> {
    if (!this.session || this.isSummarizing) return;

    const tokens = this.session.tokenUsage;
    const items = this.session.itemCount;

    if (tokens < SUMMARY_TOKEN_THRESHOLD || items <= KEEP_LAST_ITEMS) return;

    this.isSummarizing = true;
    log('orchestrator', `Context compression: ${tokens} tokens, ${items} items — summarizing`);

    try {
      const oldItems = this.session.getOldItemIds(KEEP_LAST_ITEMS);
      if (oldItems.length === 0) {
        this.isSummarizing = false;
        return;
      }

      const oldTranscripts = this.transcripts.slice(0, -KEEP_LAST_ITEMS);
      if (oldTranscripts.length === 0) {
        this.isSummarizing = false;
        return;
      }

      const conversationText = oldTranscripts
        .map(t => `${t.role}: ${t.text}`)
        .join('\n');

      const openai = new OpenAI({ apiKey: this.deps.config.openai.apiKey });
      const completion = await openai.chat.completions.create({
        model: 'gpt-4o-mini',
        temperature: 0,
        messages: [
          {
            role: 'system',
            content: 'Summarize this voice conversation in 2-3 concise sentences. Preserve any specific game details, questions asked, and answers given. This summary will be used as context for continuing the conversation.',
          },
          { role: 'user', content: conversationText },
        ],
      });

      const summary = completion.choices[0]?.message?.content?.trim();
      if (!summary) {
        this.isSummarizing = false;
        return;
      }

      log('orchestrator', `Summary: "${summary.slice(0, 100)}..."`);

      for (const itemId of oldItems) {
        this.session.deleteConversationItem(itemId);
      }

      this.session.insertSummary(`Previous conversation summary: ${summary}`);

      this.transcripts = this.transcripts.slice(-KEEP_LAST_ITEMS);
      log('orchestrator', `Pruned ${oldItems.length} items, kept last ${KEEP_LAST_ITEMS}`);
    } catch (err) {
      log('orchestrator', `Context compression failed: ${err}`);
    } finally {
      this.isSummarizing = false;
    }
  }

  // -- Truncation --

  /**
   * Notify the API how much response audio was actually played before
   * interruption. 24kHz mono PCM16 = 48000 bytes/sec → ms = bytes / 48.
   * Only meaningful when the response is still in-flight (state === speaking).
   * After response.done, the API already has the full response committed.
   */
  private truncateAtCurrentPosition(): void {
    if (!this.session) return;
    if (this.state !== 'speaking') return;
    const audioEndMs = Math.floor(this.responseAudioBytesPlayed / 48);
    this.session.truncateResponse(audioEndMs);
  }

  // -- Playback --

  private startResponsePlayback(): void {
    this.bargeinTriggered = false;
    this.responseAudioBytesPlayed = 0;
    this.responseStream = new PassThrough();

    const resource = createAudioResource(this.responseStream, {
      inputType: StreamType.Raw,
      inlineVolume: true,
    });
    resource.volume?.setVolume(1.0);

    this.deps.player.play(resource);
  }

  private stopPlayback(): void {
    if (this.responseStream && !this.responseStream.destroyed) {
      this.responseStream.destroy();
      this.responseStream = null;
    }
    this.deps.player.stop(true);
    log('orchestrator', 'Playback stopped');
  }

  private finishResponsePlayback(): void {
    if (this.responseStream && !this.responseStream.destroyed) {
      this.responseStream.end();
      this.responseStream = null;
    }

    const onPlaybackDrained = () => {
      this.playbackDraining = false;
      log('orchestrator', 'Playback fully drained — starting idle timer');
      this.resetIdleTimer();
    };

    const playerBusy = this.deps.player.state.status === AudioPlayerStatus.Playing
                    || this.deps.player.state.status === AudioPlayerStatus.Buffering;

    if (playerBusy) {
      const onIdle = () => {
        this.deps.player.off(AudioPlayerStatus.Idle, onIdle);
        onPlaybackDrained();
      };
      this.deps.player.once(AudioPlayerStatus.Idle, onIdle);

      setTimeout(() => {
        this.deps.player.off(AudioPlayerStatus.Idle, onIdle);
        if (this.playbackDraining) onPlaybackDrained();
      }, 10_000);
    } else {
      onPlaybackDrained();
    }
  }

  // -- Silence padding --
  // Discord only sends opus packets during voice activity. Both server_vad
  // and semantic_vad need continuous audio to detect speech boundaries.
  // Without silence frames, the VAD never sees speech_stopped after the
  // user goes quiet, because Discord simply stops sending packets.

  private startSilencePadding(): void {
    this.stopSilencePadding();
    this.lastRealAudioTime = Date.now();

    this.silenceInterval = setInterval(() => {
      if (!this.session?.isConnected) return;
      if (this.state !== 'active' && this.state !== 'speaking') return;

      const elapsed = Date.now() - this.lastRealAudioTime;
      if (elapsed >= SILENCE_PAD_DELAY_MS) {
        this.session.sendAudio(SILENCE_CHUNK);
      }
    }, SILENCE_PAD_INTERVAL_MS);
  }

  private stopSilencePadding(): void {
    if (this.silenceInterval) {
      clearInterval(this.silenceInterval);
      this.silenceInterval = null;
    }
  }

  // -- Idle timer --

  private resetIdleTimer(): void {
    this.clearIdleTimer();
    const ms = this.deps.config.idle.timeoutMs;
    const timerStartedAt = Date.now();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.state === 'active') {
        const sinceLastAudio = this.lastForwardAudioTime
          ? Date.now() - this.lastForwardAudioTime
          : -1;
        log('orchestrator', `${ms}ms idle — closing session (last audio ${sinceLastAudio}ms ago)`);
        this.closeSession();
        this.processQueue();
      }
    }, ms);
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  // -- State machine --

  private processQueue(): void {
    while (this.queue.length > 0) {
      const next = this.queue.shift()!;
      if (Date.now() - next.detectedAt > STALE_THRESHOLD_MS) {
        log('orchestrator', `Discarding stale queue entry for user ${next.userId}`);
        continue;
      }
      log('orchestrator', `Dequeuing user ${next.userId}`);
      this.startSession(next.userId);
      return;
    }
    this.returnToIdle();
  }

  private closeSession(): void {
    this.stopSilencePadding();
    if (this.session) {
      this.session.removeAllListeners();
      this.session.close();
      this.session = null;
    }
    this.audioBuffer = [];
    this.clearIdleTimer();
  }

  private returnToIdle(): void {
    this.transition('idle');
    this.activeUserId = null;
    this.deps.resumeAllDetectors();
  }

  private abort(): void {
    this.stopPlayback();
    this.closeSession();
    this.returnToIdle();
  }

  private transition(newState: PipelineState): void {
    log('orchestrator', `${this.state} → ${newState}`);
    this.state = newState;
  }
}
