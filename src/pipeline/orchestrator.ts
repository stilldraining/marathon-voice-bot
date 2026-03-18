import { AudioPlayer, AudioPlayerStatus, createAudioResource, StreamType } from '@discordjs/voice';
import { PassThrough } from 'stream';
import { ToneType } from './audio';
import { RealtimeSession, RealtimeConfig, RealtimeTool, FunctionCallEvent, convert24kMonoTo48kStereo } from './realtime';
import { retrieveContext, formatResultsForModel } from '../knowledge/retriever';
import { searchLiveInfo } from '../knowledge/live-search';
import { log, timer } from '../utils/logger';
import type { Config } from '../utils/config';

export type PipelineState = 'idle' | 'activated' | 'speaking' | 'cooldown';

const MAX_QUEUE_DEPTH = 3;
const COOLDOWN_MS = 500;
const STALE_THRESHOLD_MS = 60_000;

interface QueueEntry {
  userId: string;
  detectedAt: number;
}

export interface OrchestratorDeps {
  config: Config;
  player: AudioPlayer;
  playTone: (type: ToneType) => Promise<void>;
  pauseDetectors: () => void;
  resumeDetectors: () => void;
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

  constructor(deps: OrchestratorDeps) {
    this.deps = deps;
  }

  get currentState(): PipelineState {
    return this.state;
  }

  get queueDepth(): number {
    return this.queue.length;
  }

  async handleWakeDetection(userId: string): Promise<void> {
    if (this.state === 'idle') {
      await this.activate(userId);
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
   * Buffer 24kHz mono PCM16 audio from the user while in Activated state.
   */
  forwardAudio(userId: string, chunk: Buffer): void {
    if (this.state === 'activated' && this.activeUserId === userId) {
      this.audioBuffer.push(chunk);
    }
  }

  /**
   * Called by VoiceManager when the active user stops speaking
   * (Discord's AfterSilence detection). Sends the buffered audio
   * to the Realtime API as a batch, then requests a response.
   */
  async handleSpeechEnd(userId: string): Promise<void> {
    if (this.state !== 'activated' || this.activeUserId !== userId) return;
    if (this.audioBuffer.length === 0) {
      log('orchestrator', 'Speech ended but no audio buffered, returning to idle');
      this.returnToIdle();
      return;
    }

    const totalBytes = this.audioBuffer.reduce((sum, b) => sum + b.length, 0);
    log('orchestrator', `Speech ended — ${this.audioBuffer.length} chunks, ${(totalBytes / 1024).toFixed(1)}KB`);

    const e2eEnd = timer('e2e');

    try {
      const apiKey = this.deps.config.openai.apiKey;
      if (!apiKey) throw new Error('OPENAI_API_KEY is required');

      const tools = getTools(this.deps.config);
      const realtimeConfig: RealtimeConfig = {
        apiKey,
        voice: this.deps.config.openai.realtimeVoice || 'ash',
        tools: tools.length > 0 ? tools : undefined,
      };

      const session = new RealtimeSession(realtimeConfig);

      session.on('speaking', () => {
        e2eEnd();
        log('orchestrator', 'AI speaking — pausing detectors');
        this.transition('speaking');
        this.deps.pauseDetectors();
        this.startResponsePlayback();
      });

      session.on('audio', (audioChunk: Buffer) => {
        const discordPcm = convert24kMonoTo48kStereo(audioChunk);
        if (this.responseStream && !this.responseStream.destroyed) {
          this.responseStream.write(discordPcm);
        }
      });

      session.on('done', () => {
        log('orchestrator', 'Response complete');
        this.finishResponsePlayback();
      });

      session.on('function_call', (call: FunctionCallEvent) => {
        this.handleFunctionCall(call).catch((err) => {
          log('orchestrator', `Function call error: ${err}`);
        });
      });

      session.on('error', (err: Error) => {
        log('orchestrator', `Realtime error: ${err.message}`);
        this.deps.playTone('error').catch(() => {});
        this.cleanupSession();
        this.enterCooldown();
      });

      await session.connect();
      this.session = session;

      const combined = Buffer.concat(this.audioBuffer);
      this.audioBuffer = [];
      session.sendAudio(combined);
      session.commitAndRespond();

      log('orchestrator', `Sent ${(combined.length / 1024).toFixed(1)}KB audio to Realtime API — waiting for response`);
    } catch (err) {
      log('orchestrator', `Failed to start Realtime session: ${err}`);
      this.audioBuffer = [];
      await this.deps.playTone('error');
      this.returnToIdle();
    }
  }

  destroy(): void {
    this.cleanupSession();
    this.responseStream = null;
    this.audioBuffer = [];
    this.queue = [];
    this.state = 'idle';
    this.activeUserId = null;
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

        const results = await retrieveContext(query, {
          supabaseUrl: config.supabase.url,
          supabaseKey: config.supabase.secretKey,
          openaiApiKey: config.openai.apiKey,
        });

        const formatted = formatResultsForModel(results);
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

      default:
        log('orchestrator', `Unknown function: ${call.name}`);
        this.session.sendToolResult(call.callId, `Unknown function: ${call.name}`);
    }
  }

  // -- State machine --

  private async activate(userId: string): Promise<void> {
    this.transition('activated');
    this.activeUserId = userId;
    this.audioBuffer = [];
    log('orchestrator', `Activated for user ${userId} — listening for question`);

    await this.deps.playTone('confirmation');
  }

  private startResponsePlayback(): void {
    this.responseStream = new PassThrough();

    const resource = createAudioResource(this.responseStream, {
      inputType: StreamType.Raw,
      inlineVolume: true,
    });
    resource.volume?.setVolume(1.0);

    this.deps.player.play(resource);
  }

  private finishResponsePlayback(): void {
    if (this.responseStream && !this.responseStream.destroyed) {
      this.responseStream.end();
      this.responseStream = null;
    }

    this.cleanupSession();

    if (this.state !== 'speaking') {
      this.enterCooldown();
      return;
    }

    const onIdle = () => {
      this.deps.player.off(AudioPlayerStatus.Idle, onIdle);
      this.enterCooldown();
    };
    this.deps.player.on(AudioPlayerStatus.Idle, onIdle);

    setTimeout(() => {
      this.deps.player.off(AudioPlayerStatus.Idle, onIdle);
      if (this.state === 'speaking') {
        this.enterCooldown();
      }
    }, 15_000);
  }

  private cleanupSession(): void {
    if (this.session) {
      this.session.removeAllListeners();
      this.session.close();
      this.session = null;
    }
    this.audioBuffer = [];
  }

  private enterCooldown(): void {
    this.transition('cooldown');
    this.activeUserId = null;

    setTimeout(() => {
      while (this.queue.length > 0) {
        const next = this.queue.shift()!;
        if (Date.now() - next.detectedAt > STALE_THRESHOLD_MS) {
          log('orchestrator', `Discarding stale queue entry for user ${next.userId}`);
          continue;
        }
        log('orchestrator', `Dequeuing user ${next.userId}`);
        this.activate(next.userId);
        return;
      }

      this.returnToIdle();
    }, COOLDOWN_MS);
  }

  private returnToIdle(): void {
    this.transition('idle');
    this.activeUserId = null;
    this.deps.resumeDetectors();
  }

  private abort(): void {
    this.cleanupSession();
    if (this.responseStream && !this.responseStream.destroyed) {
      this.responseStream.end();
      this.responseStream = null;
    }
    this.returnToIdle();
  }

  private transition(newState: PipelineState): void {
    log('orchestrator', `${this.state} → ${newState}`);
    this.state = newState;
  }
}
