import {
  joinVoiceChannel,
  VoiceConnection,
  VoiceConnectionStatus,
  VoiceConnectionDisconnectReason,
  entersState,
  EndBehaviorType,
  AudioPlayer,
  AudioPlayerStatus,
  createAudioPlayer,
  NoSubscriberBehavior,
} from '@discordjs/voice';
import type { VoiceBasedChannel } from 'discord.js';
import { ChildProcess } from 'child_process';
import { Transform, TransformCallback } from 'stream';
import prism from 'prism-media';

import { createResamplerProcess, createResampler24kProcess, createToneResource, ToneType } from '../pipeline/audio';
import { WakeWordDetector, WakeDetectionEvent } from '../pipeline/wake';
import { Orchestrator } from '../pipeline/orchestrator';
import { log } from '../utils/logger';
import type { Config } from '../utils/config';

class ResilientOpusDecoder extends Transform {
  private decoder: prism.opus.Decoder;

  constructor() {
    super();
    this.decoder = new prism.opus.Decoder({
      frameSize: 960,
      channels: 2,
      rate: 48000,
    });
    this.decoder.on('data', (chunk: Buffer) => this.push(chunk));
    this.decoder.on('end', () => this.push(null));
  }

  _transform(chunk: Buffer, _encoding: string, callback: TransformCallback): void {
    try {
      this.decoder.write(chunk);
    } catch {
      // drop bad packet silently
    }
    callback();
  }

  _destroy(): void {
    this.decoder.destroy();
  }
}

interface UserPipeline {
  opusDecoder: ResilientOpusDecoder;
  resampler16k: ChildProcess;
  resampler24k: ChildProcess;
  wakeDetector: WakeWordDetector;
}

export class VoiceManager {
  private connection: VoiceConnection | null = null;
  private player: AudioPlayer;
  private userPipelines = new Map<string, UserPipeline>();
  private config: Config;
  private keywordPath: string;
  private orchestrator: Orchestrator;

  constructor(config: Config, keywordPath: string) {
    this.config = config;
    this.keywordPath = keywordPath;

    this.player = createAudioPlayer({
      behaviors: { noSubscriber: NoSubscriberBehavior.Pause },
    });

    this.player.on('error', (err) => {
      log('player', `AudioPlayer error: ${err.message}`);
    });

    this.orchestrator = new Orchestrator({
      config,
      player: this.player,
      playTone: (type) => this.playTone(type),
      pauseDetector: (userId) => this.pauseDetector(userId),
      resumeDetector: (userId) => this.resumeDetector(userId),
      pauseAllDetectors: () => this.pauseAllDetectors(),
      resumeAllDetectors: () => this.resumeAllDetectors(),
    });
  }

  async join(channel: VoiceBasedChannel): Promise<void> {
    if (this.connection) {
      throw new Error('Already connected to a voice channel in this guild.');
    }

    const connection = joinVoiceChannel({
      channelId: channel.id,
      guildId: channel.guild.id,
      adapterCreator: channel.guild.voiceAdapterCreator,
      selfDeaf: false,
      selfMute: false,
    });

    await entersState(connection, VoiceConnectionStatus.Ready, 30_000);
    log('voice', `Joined voice channel: ${channel.name}`);

    connection.subscribe(this.player);
    this.connection = connection;

    this.setupConnectionStateListeners(connection);
    this.setupSpeakingListeners(connection);
  }

  private setupConnectionStateListeners(connection: VoiceConnection): void {
    connection.on('stateChange', async (_oldState, newState) => {
      if (newState.status === VoiceConnectionStatus.Disconnected) {
        if (
          newState.reason === VoiceConnectionDisconnectReason.WebSocketClose &&
          newState.closeCode === 4014
        ) {
          // Bot was moved or disconnected by a moderator — don't reconnect
          log('voice', 'Disconnected by server (4014) — destroying connection');
          connection.destroy();
          return;
        }

        // Attempt reconnect for transient disconnects
        try {
          log('voice', 'Voice connection disconnected — attempting reconnect...');
          await Promise.race([
            entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
            entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
          ]);
          log('voice', 'Voice connection reconnecting...');
        } catch {
          log('voice', 'Reconnect failed — destroying connection');
          if (connection.state.status !== VoiceConnectionStatus.Destroyed) {
            connection.destroy();
          }
        }
      } else if (newState.status === VoiceConnectionStatus.Destroyed) {
        log('voice', 'Voice connection destroyed — cleaning up');
        this.orchestrator.destroy();
        this.cleanupAllUsers();
        this.connection = null;
      }
    });
  }

  leave(): void {
    this.orchestrator.destroy();
    this.cleanupAllUsers();
    if (this.connection) {
      this.connection.destroy();
      this.connection = null;
      log('voice', 'Left voice channel.');
    }
  }

  get isConnected(): boolean {
    return this.connection !== null;
  }

  get state(): string {
    return this.orchestrator.currentState;
  }

  get queueDepth(): number {
    return this.orchestrator.queueDepth;
  }

  get channelId(): string | null {
    return this.connection?.joinConfig?.channelId ?? null;
  }

  getStats() {
    return this.orchestrator.getStats();
  }

  pauseDetector(userId: string): void {
    const pipeline = this.userPipelines.get(userId);
    if (pipeline) pipeline.wakeDetector.pause();
  }

  resumeDetector(userId: string): void {
    const pipeline = this.userPipelines.get(userId);
    if (pipeline) pipeline.wakeDetector.resume();
  }

  pauseAllDetectors(): void {
    for (const pipeline of this.userPipelines.values()) {
      pipeline.wakeDetector.pause();
    }
  }

  resumeAllDetectors(): void {
    for (const pipeline of this.userPipelines.values()) {
      pipeline.wakeDetector.resume();
    }
  }

  removeUser(userId: string): void {
    const pipeline = this.userPipelines.get(userId);
    if (!pipeline) return;

    pipeline.wakeDetector.destroy();
    pipeline.resampler16k.kill();
    pipeline.resampler24k.kill();
    this.userPipelines.delete(userId);
    this.orchestrator.removeFromQueue(userId);
    log('voice', `Cleaned up pipeline for user ${userId}`);
  }

  async playTone(type: ToneType): Promise<void> {
    const resource = createToneResource(type);
    this.player.play(resource);

    return new Promise<void>((resolve) => {
      const onIdle = () => {
        this.player.off(AudioPlayerStatus.Idle, onIdle);
        resolve();
      };
      this.player.once(AudioPlayerStatus.Idle, onIdle);
      setTimeout(() => {
        this.player.off(AudioPlayerStatus.Idle, onIdle);
        resolve();
      }, 2000);
    });
  }

  // -- private --

  private setupSpeakingListeners(connection: VoiceConnection): void {
    connection.receiver.speaking.on('start', (userId: string) => {
      if (!this.userPipelines.has(userId)) {
        this.subscribeToUser(connection, userId);
      }
    });
  }

  private subscribeToUser(connection: VoiceConnection, userId: string): void {
    log('voice', `Subscribing to user ${userId}`);

    const opusStream = connection.receiver.subscribe(userId, {
      end: { behavior: EndBehaviorType.Manual },
    });

    const opusDecoder = new ResilientOpusDecoder();
    const resampler16k = createResamplerProcess();
    const resampler24k = createResampler24kProcess();

    const wakeDetector = new WakeWordDetector(
      this.config.picovoice.accessKey,
      this.keywordPath,
      userId,
    );

    wakeDetector.on('detection', (event: WakeDetectionEvent) => {
      this.orchestrator.handleWakeDetection(event.userId).catch((err) => {
        log('voice', `Wake handler error: ${err}`);
      });
    });

    opusStream.pipe(opusDecoder);

    opusDecoder.on('data', (chunk: Buffer) => {
      const pipeline = this.userPipelines.get(userId);
      if (!pipeline) return;
      if (pipeline.resampler16k.stdin && !pipeline.resampler16k.stdin.destroyed) {
        pipeline.resampler16k.stdin.write(chunk);
      }
      if (pipeline.resampler24k.stdin && !pipeline.resampler24k.stdin.destroyed) {
        pipeline.resampler24k.stdin.write(chunk);
      }
    });

    // 16kHz output → Porcupine wake word detection
    resampler16k.stdout!.on('data', (chunk: Buffer) => {
      wakeDetector.processAudio(chunk);
    });

    // 24kHz output → Realtime API (via orchestrator — streamed continuously)
    resampler24k.stdout!.on('data', (chunk: Buffer) => {
      this.orchestrator.forwardAudio(userId, chunk);
    });

    opusStream.on('error', (err) => {
      log('voice', `Opus stream error for user ${userId}: ${err.message}`);
    });

    const respawnResampler = (
      label: string,
      oldProc: ChildProcess,
      factory: () => ChildProcess,
      onData: (chunk: Buffer) => void,
      key: 'resampler16k' | 'resampler24k',
    ) => {
      oldProc.on('exit', (code) => {
        log('voice', `FFmpeg ${label} for user ${userId} exited (code=${code})`);
        if (code !== 0 && code !== null && this.userPipelines.has(userId)) {
          log('voice', `Respawning FFmpeg ${label} for user ${userId}`);
          const pipeline = this.userPipelines.get(userId);
          if (pipeline) {
            const newProc = factory();
            newProc.stdout!.on('data', onData);
            respawnResampler(label, newProc, factory, onData, key);
            pipeline[key] = newProc;
          }
        }
      });
    };

    respawnResampler('16k', resampler16k, createResamplerProcess, (chunk) => {
      wakeDetector.processAudio(chunk);
    }, 'resampler16k');

    respawnResampler('24k', resampler24k, createResampler24kProcess, (chunk) => {
      this.orchestrator.forwardAudio(userId, chunk);
    }, 'resampler24k');

    this.userPipelines.set(userId, { opusDecoder, resampler16k, resampler24k, wakeDetector });
    log('voice', `Pipeline active for user ${userId} (16kHz + 24kHz)`);
  }

  private cleanupAllUsers(): void {
    for (const [userId] of this.userPipelines) {
      this.removeUser(userId);
    }
  }
}
