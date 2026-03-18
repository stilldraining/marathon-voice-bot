import { EventEmitter } from 'events';
import WebSocket from 'ws';
import { log, timer } from '../utils/logger';
import { getSystemPrompt } from '../knowledge/system-prompt-loader';

const REALTIME_URL = 'wss://api.openai.com/v1/realtime?model=gpt-realtime';
const CONNECT_TIMEOUT_MS = 10_000;
const SESSION_TIMEOUT_MS = 30_000;

export interface RealtimeConfig {
  apiKey: string;
  voice?: string;
  tools?: RealtimeTool[];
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
 * OpenAI Realtime API client. Opens a WebSocket, sends PCM16 audio,
 * receives PCM16 response audio. Supports function calling for RAG.
 *
 * Events:
 *  - 'audio'         (buffer: Buffer)         — 24kHz mono PCM16 response chunk
 *  - 'speaking'                               — first audio chunk of response
 *  - 'done'                                   — response complete
 *  - 'transcript'    (text: string)           — input transcription (if enabled)
 *  - 'function_call' (call: FunctionCallEvent) — model wants to call a tool
 *  - 'error'         (err: Error)             — error
 */
export class RealtimeSession extends EventEmitter {
  private ws: WebSocket | null = null;
  private config: RealtimeConfig;
  private sessionTimeout: ReturnType<typeof setTimeout> | null = null;
  private responseAudioChunks: Buffer[] = [];
  private firstAudioEmitted = false;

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
        this.clearSessionTimeout();
      });
    });
  }

  sendAudio(pcm16_24k: Buffer): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;

    this.ws.send(JSON.stringify({
      type: 'input_audio_buffer.append',
      audio: pcm16_24k.toString('base64'),
    }));
  }

  /**
   * Commit the audio buffer and request a response.
   * Mirrors the reference implementation's batch approach.
   */
  commitAndRespond(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;

    this.ws.send(JSON.stringify({ type: 'input_audio_buffer.commit' }));
    this.ws.send(JSON.stringify({ type: 'response.create' }));
    log('realtime', 'Audio committed — response requested');
  }

  close(): void {
    this.clearSessionTimeout();

    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // already closed
      }
      this.ws = null;
    }

    this.responseAudioChunks = [];
    this.firstAudioEmitted = false;
  }

  get isConnected(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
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

  private configureSession(): void {
    if (!this.ws) return;

    const sessionConfig: Record<string, any> = {
      instructions: getSystemPrompt(),
      modalities: ['audio', 'text'],
      voice: this.config.voice || 'ash',
      input_audio_format: 'pcm16',
      output_audio_format: 'pcm16',
      input_audio_transcription: {
        model: 'gpt-4o-mini-transcribe',
      },
      turn_detection: null,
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

    this.sessionTimeout = setTimeout(() => {
      log('realtime', 'Session timeout — closing');
      this.close();
      this.emit('done');
    }, SESSION_TIMEOUT_MS);

    log('realtime', 'Session configured (manual turn detection, voice: ' + (this.config.voice || 'ash') + ')');
  }

  private handleEvent(event: any): void {
    switch (event.type) {
      case 'session.created':
        log('realtime', 'Session created');
        break;

      case 'session.updated':
        log('realtime', `Session updated — tools: ${JSON.stringify(event.session?.tools?.map((t: any) => t.name) ?? [])}, tool_choice: ${event.session?.tool_choice ?? 'not set'}`);
        break;

      case 'input_audio_buffer.speech_started':
        log('realtime', 'Speech detected by VAD');
        break;

      case 'input_audio_buffer.speech_stopped':
        log('realtime', 'Speech ended (VAD)');
        break;

      case 'response.created':
        log('realtime', 'Generating response...');
        this.responseAudioChunks = [];
        this.firstAudioEmitted = false;
        break;

      case 'response.audio.delta':
        if (event.delta) {
          const audioBuffer = Buffer.from(event.delta, 'base64');
          this.responseAudioChunks.push(audioBuffer);

          if (!this.firstAudioEmitted) {
            this.firstAudioEmitted = true;
            this.emit('speaking');
            log('realtime', 'First audio chunk received');
          }

          this.emit('audio', audioBuffer);
        }
        break;

      case 'response.audio.done':
        log('realtime', `Audio complete (${this.responseAudioChunks.length} chunks)`);
        break;

      case 'response.done': {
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

      default:
        log('realtime', `Event: ${event.type}`);
        break;
    }
  }

  private clearSessionTimeout(): void {
    if (this.sessionTimeout) {
      clearTimeout(this.sessionTimeout);
      this.sessionTimeout = null;
    }
  }
}

/**
 * Convert 24kHz mono PCM16 to 48kHz stereo PCM16 for Discord playback.
 * Adapted from Emmanuek5/openai-realtime-discordbot.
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
