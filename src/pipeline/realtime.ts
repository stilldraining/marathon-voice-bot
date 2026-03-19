import { EventEmitter } from 'events';
import WebSocket from 'ws';
import { log, timer } from '../utils/logger';
import { getSystemPrompt } from '../knowledge/system-prompt-loader';
import type { VadType, VadEagerness } from '../utils/config';

const REALTIME_URL = 'wss://api.openai.com/v1/realtime?model=gpt-realtime';
const CONNECT_TIMEOUT_MS = 10_000;
const MAX_SESSION_MS = 55 * 60 * 1000; // 55 min (API limit is 60)

export interface RealtimeConfig {
  apiKey: string;
  voice?: string;
  tools?: RealtimeTool[];
  vadType?: VadType;
  vadEagerness?: VadEagerness;
}

export interface RealtimeTool {
  name: string;
  description: string;
  parameters: Record<string, any>;
}

export interface FunctionCallEvent {
  callId: string;
  name: string;
  arguments: string;
}

/**
 * Persistent OpenAI Realtime API session. Opens a WebSocket, streams PCM16
 * audio continuously, uses server_vad with create_response for fully automatic
 * turn detection, response generation, and interruption handling.
 *
 * Events:
 *  - 'audio'          (buffer: Buffer)          — 24kHz mono PCM16 response chunk
 *  - 'speaking'                                 — first audio chunk of a response
 *  - 'done'                                     — response complete (no pending tool calls)
 *  - 'interrupted'                              — server detected speech during response
 *  - 'transcript'     (text: string)            — input transcription
 *  - 'function_call'  (call: FunctionCallEvent) — model wants to call a tool
 *  - 'error'          (err: Error)              — error
 */
export class RealtimeSession extends EventEmitter {
  private ws: WebSocket | null = null;
  private config: RealtimeConfig;
  private maxSessionTimer: ReturnType<typeof setTimeout> | null = null;
  private firstAudioEmitted = false;
  private isSpeaking = false;
  private conversationItems: string[] = [];
  private latestTokenUsage = 0;
  private currentResponseItemId: string | null = null;
  private responseAudioBytes = 0;

  constructor(config: RealtimeConfig) {
    super();
    this.config = config;
  }

  async connect(): Promise<void> {
    const end = timer('realtime-connect');

    return new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error('Realtime API connection timed out'));
        this.close();
      }, CONNECT_TIMEOUT_MS);

      const ws = new WebSocket(REALTIME_URL, {
        headers: {
          Authorization: `Bearer ${this.config.apiKey}`,
          'OpenAI-Beta': 'realtime=v1',
        },
      });

      ws.on('open', () => {
        clearTimeout(timeout);
        end();
        log('realtime', 'Connected to OpenAI Realtime API');
        this.ws = ws;
        this.configureSession();
        resolve();
      });

      ws.on('message', (data: WebSocket.Data) => {
        try {
          const event = JSON.parse(data.toString());
          this.handleEvent(event);
        } catch {
          // ignore parse errors
        }
      });

      ws.on('error', (err) => {
        clearTimeout(timeout);
        log('realtime', `WebSocket error: ${err.message}`);
        this.emit('error', err);
        reject(err);
      });

      ws.on('close', (code, reason) => {
        clearTimeout(timeout);
        log('realtime', `WebSocket closed (${code}): ${reason}`);
        this.ws = null;
        this.clearMaxSessionTimer();
      });
    });
  }

  /**
   * Stream a chunk of 24kHz mono PCM16 audio to the API.
   * Called continuously while the active user's audio is flowing.
   */
  sendAudio(pcm16_24k: Buffer): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;

    this.ws.send(JSON.stringify({
      type: 'input_audio_buffer.append',
      audio: pcm16_24k.toString('base64'),
    }));
  }

  /**
   * Send a tool result back to the API after handling a function call.
   */
  sendToolResult(callId: string, result: string): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;

    this.ws.send(JSON.stringify({
      type: 'conversation.item.create',
      item: {
        type: 'function_call_output',
        call_id: callId,
        output: result,
      },
    }));

    this.ws.send(JSON.stringify({ type: 'response.create' }));
    log('realtime', `Tool result sent for call ${callId} — requesting response`);
  }

  /**
   * Manually cancel the in-flight response (used when another user
   * interrupts via wake word — server VAD won't catch that since
   * we only stream the active user's audio).
   */
  cancelResponse(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;

    this.isSpeaking = false;
    this.firstAudioEmitted = false;
    this.ws.send(JSON.stringify({ type: 'response.cancel' }));
    this.ws.send(JSON.stringify({ type: 'output_audio_buffer.clear' }));
    log('realtime', 'Manually cancelled response');
  }

  close(): void {
    this.clearMaxSessionTimer();

    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // already closed
      }
      this.ws = null;
    }

    this.firstAudioEmitted = false;
    this.isSpeaking = false;
  }

  get isConnected(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  get tokenUsage(): number {
    return this.latestTokenUsage;
  }

  get itemCount(): number {
    return this.conversationItems.length;
  }

  deleteConversationItem(itemId: string): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify({
      type: 'conversation.item.delete',
      item_id: itemId,
    }));
  }

  insertSummary(summaryText: string): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify({
      type: 'conversation.item.create',
      previous_item_id: 'root',
      item: {
        type: 'message',
        role: 'system',
        content: [{ type: 'input_text', text: summaryText }],
      },
    }));
    log('realtime', 'Inserted conversation summary as system message');
  }

  getOldItemIds(keepLast: number): string[] {
    if (this.conversationItems.length <= keepLast) return [];
    return this.conversationItems.slice(0, this.conversationItems.length - keepLast);
  }

  /**
   * Tell the API how much response audio was actually played before the
   * user interrupted. This keeps the conversation history aligned with
   * what the user actually heard (WebSocket clients must do this manually;
   * WebRTC gets it for free).
   */
  truncateResponse(audioEndMs: number): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    if (!this.currentResponseItemId) return;

    this.ws.send(JSON.stringify({
      type: 'conversation.item.truncate',
      item_id: this.currentResponseItemId,
      content_index: 0,
      audio_end_ms: audioEndMs,
    }));

    log('realtime', `Truncated response ${this.currentResponseItemId} at ${audioEndMs}ms`);
  }

  get responseItemId(): string | null {
    return this.currentResponseItemId;
  }

  get vadType(): VadType {
    return this.config.vadType || 'server_vad';
  }

  private configureSession(): void {
    if (!this.ws) return;

    const vadType = this.config.vadType || 'server_vad';
    const turnDetection: Record<string, any> = vadType === 'semantic_vad'
      ? {
          type: 'semantic_vad',
          eagerness: this.config.vadEagerness || 'medium',
          create_response: true,
          interrupt_response: true,
        }
      : {
          type: 'server_vad',
          create_response: true,
          interrupt_response: true,
          silence_duration_ms: 400,
          threshold: 0.5,
        };

    const sessionConfig: Record<string, any> = {
      instructions: getSystemPrompt(),
      modalities: ['audio', 'text'],
      voice: this.config.voice || 'ash',
      input_audio_format: 'pcm16',
      output_audio_format: 'pcm16',
      max_response_output_tokens: 200,
      input_audio_transcription: {
        model: 'gpt-4o-mini-transcribe',
      },
      turn_detection: turnDetection,
    };

    if (this.config.tools && this.config.tools.length > 0) {
      sessionConfig.tools = this.config.tools.map(tool => ({
        type: 'function',
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      }));
      sessionConfig.tool_choice = 'auto';
      log('realtime', `Registered ${this.config.tools.length} tool(s): ${this.config.tools.map(t => t.name).join(', ')}`);
    }

    this.ws.send(JSON.stringify({
      type: 'session.update',
      session: sessionConfig,
    }));

    this.maxSessionTimer = setTimeout(() => {
      log('realtime', 'Max session duration reached (55min) — closing');
      this.close();
      this.emit('error', new Error('Session duration limit reached'));
    }, MAX_SESSION_MS);

    log('realtime', `Session configured (${vadType}${vadType === 'semantic_vad' ? ` eagerness=${this.config.vadEagerness || 'medium'}` : ''}, voice: ${this.config.voice || 'ash'})`);
  }

  private handleEvent(event: any): void {
    switch (event.type) {
      case 'session.created':
        log('realtime', 'Session created');
        break;

      case 'session.updated': {
        const td = event.session?.turn_detection;
        const tdType = td?.type ?? 'none';
        const toolNames = event.session?.tools?.map((t: any) => t.name) ?? [];
        log('realtime', `Session updated — turn_detection: ${tdType}${td?.eagerness ? ` (eagerness=${td.eagerness})` : ''}, tools: ${JSON.stringify(toolNames)}`);
        break;
      }

      case 'input_audio_buffer.speech_started':
        log('realtime', `Speech detected by VAD (item: ${event.item_id})`);
        if (this.isSpeaking) {
          log('realtime', 'User interrupted during response — server will auto-cancel');
          this.isSpeaking = false;
          this.firstAudioEmitted = false;
          this.emit('interrupted');
        }
        break;

      case 'input_audio_buffer.speech_stopped':
        log('realtime', 'Speech ended (server VAD)');
        break;

      case 'input_audio_buffer.committed':
        log('realtime', `Audio committed (item: ${event.item_id})`);
        break;

      case 'response.created':
        log('realtime', 'Generating response...');
        this.firstAudioEmitted = false;
        this.currentResponseItemId = null;
        this.responseAudioBytes = 0;
        break;

      case 'response.audio.delta':
        if (event.delta) {
          const audioBuffer = Buffer.from(event.delta, 'base64');
          this.responseAudioBytes += audioBuffer.length;

          if (!this.firstAudioEmitted) {
            this.firstAudioEmitted = true;
            this.isSpeaking = true;
            this.emit('speaking');
            log('realtime', 'First audio chunk received');
          }

          this.emit('audio', audioBuffer);
        }
        break;

      case 'response.audio.done':
        log('realtime', 'Audio stream complete');
        break;

      case 'response.audio_transcript.done':
        if (event.transcript) {
          this.emit('response_transcript', event.transcript);
        }
        break;

      case 'response.done': {
        this.isSpeaking = false;
        const status = event.response?.status;
        const usage = event.response?.usage;
        if (usage) {
          this.latestTokenUsage = (usage.total_tokens ?? 0);
          log('realtime', `Token usage: ${this.latestTokenUsage} total (input: ${usage.input_tokens ?? 0}, output: ${usage.output_tokens ?? 0})`);
        }

        if (status === 'cancelled') {
          log('realtime', 'Response done (cancelled by interruption)');
          break;
        }

        if (status === 'failed') {
          const details = event.response?.status_details;
          const errorCode = details?.error?.code;
          const errorMsg = details?.error?.message || '';
          log('realtime', `Response failed: ${JSON.stringify(details)}`);

          if (errorCode === 'rate_limit_exceeded') {
            const waitMatch = errorMsg.match(/try again in ([\d.]+)s/);
            const waitSec = waitMatch ? Math.ceil(parseFloat(waitMatch[1])) + 1 : 5;
            log('realtime', `Rate limited — retrying in ${waitSec}s`);
            this.emit('rate_limited', waitSec);
            setTimeout(() => {
              if (this.ws && this.ws.readyState === WebSocket.OPEN) {
                this.ws.send(JSON.stringify({ type: 'response.create' }));
                log('realtime', 'Retrying response after rate limit');
              }
            }, waitSec * 1000);
          } else {
            this.emit('done');
          }
          break;
        }

        const hasToolCalls = event.response?.output?.some(
          (item: any) => item.type === 'function_call'
        );
        if (hasToolCalls) {
          log('realtime', 'Response contains function call(s) — waiting for tool results');
        } else {
          log('realtime', 'Response complete');
          this.emit('done');
        }
        break;
      }

      case 'response.cancelled':
        log('realtime', 'Response cancelled (interrupted)');
        this.isSpeaking = false;
        this.firstAudioEmitted = false;
        break;

      case 'output_audio_buffer.cleared':
        log('realtime', 'Output audio buffer cleared (conversation truncated to played audio)');
        break;

      case 'response.function_call_arguments.done':
        log('realtime', `Function call: ${event.name}(${event.arguments})`);
        this.emit('function_call', {
          callId: event.call_id,
          name: event.name,
          arguments: event.arguments,
        } as FunctionCallEvent);
        break;

      case 'conversation.item.input_audio_transcription.completed':
        if (event.transcript) {
          log('realtime', `User said: "${event.transcript}"`);
          this.emit('transcript', event.transcript);
        }
        break;

      case 'error':
        log('realtime', `API error: ${JSON.stringify(event.error)}`);
        this.emit('error', new Error(event.error?.message || 'Unknown Realtime API error'));
        break;

      case 'conversation.item.created':
        if (event.item?.id) {
          this.conversationItems.push(event.item.id);
        }
        break;

      case 'conversation.item.deleted':
        this.conversationItems = this.conversationItems.filter(id => id !== event.item_id);
        break;

      case 'response.output_item.added':
        if (event.item?.type === 'message' && event.item?.id) {
          this.currentResponseItemId = event.item.id;
        }
        break;

      case 'response.output_item.done':
      case 'response.content_part.added':
      case 'response.content_part.done':
      case 'response.text.delta':
      case 'response.text.done':
      case 'conversation.item.truncated':
        break;

      default:
        log('realtime', `Event: ${event.type}`);
        break;
    }
  }

  private clearMaxSessionTimer(): void {
    if (this.maxSessionTimer) {
      clearTimeout(this.maxSessionTimer);
      this.maxSessionTimer = null;
    }
  }
}

/**
 * Convert 24kHz mono PCM16 to 48kHz stereo PCM16 for Discord playback.
 */
export function convert24kMonoTo48kStereo(input: Buffer): Buffer {
  const inputSamples = input.length / 2;
  const outputSamples = inputSamples * 2;
  const output = Buffer.allocUnsafe(outputSamples * 4);

  for (let i = 0; i < inputSamples; i++) {
    const sample = input.readInt16LE(i * 2);
    const outIdx1 = i * 2 * 4;
    const outIdx2 = (i * 2 + 1) * 4;

    if (outIdx2 + 3 < output.length) {
      output.writeInt16LE(sample, outIdx1);
      output.writeInt16LE(sample, outIdx1 + 2);
      output.writeInt16LE(sample, outIdx2);
      output.writeInt16LE(sample, outIdx2 + 2);
    }
  }

  return output;
}
