import { EventEmitter } from 'events';
import { Porcupine, BuiltinKeyword } from '@picovoice/porcupine-node';
import { log, timer } from '../utils/logger';

const FRAME_LENGTH = 512; // samples per Porcupine frame
const BYTES_PER_FRAME = FRAME_LENGTH * 2; // 16-bit = 2 bytes per sample

export interface WakeDetectionEvent {
  userId: string;
  timestamp: number;
}

export class WakeWordDetector extends EventEmitter {
  private porcupine: Porcupine;
  private paused = false;
  private carryOver: Buffer = Buffer.alloc(0);
  private userId: string;

  /**
   * @param accessKey Picovoice access key
   * @param keywordPath Absolute path to .ppn file, or a BuiltinKeyword value for testing
   * @param userId Discord user ID this detector is tracking
   * @param sensitivity Detection sensitivity 0.0–1.0 (default 0.5)
   */
  constructor(
    accessKey: string,
    keywordPath: string,
    userId: string,
    sensitivity: number = 0.5,
  ) {
    super();
    this.userId = userId;

    const isBuiltin = Object.values(BuiltinKeyword).includes(keywordPath as BuiltinKeyword);
    const keywords = isBuiltin ? [keywordPath] : [keywordPath];

    this.porcupine = new Porcupine(
      accessKey,
      keywords,
      [sensitivity],
    );

    log('wake', `Initialized for user ${userId} (frameLength=${this.porcupine.frameLength}, sampleRate=${this.porcupine.sampleRate})`);
  }

  /**
   * Feed 16 kHz mono s16le PCM audio into the detector.
   * Buffers partial frames and carries over leftover bytes.
   */
  processAudio(pcmBuffer: Buffer): void {
    if (this.paused) return;

    let data = this.carryOver.length > 0
      ? Buffer.concat([this.carryOver, pcmBuffer])
      : pcmBuffer;

    let offset = 0;
    while (offset + BYTES_PER_FRAME <= data.length) {
      const frame = new Int16Array(
        data.buffer,
        data.byteOffset + offset,
        FRAME_LENGTH,
      );

      const keywordIndex = this.porcupine.process(frame);
      if (keywordIndex >= 0) {
        const end = timer('wake');
        log('wake', `Detection! user=${this.userId}`);
        end();
        this.emit('detection', {
          userId: this.userId,
          timestamp: Date.now(),
        } satisfies WakeDetectionEvent);
      }

      offset += BYTES_PER_FRAME;
    }

    // Carry leftover bytes to next call
    this.carryOver = offset < data.length
      ? Buffer.from(data.subarray(offset))
      : Buffer.alloc(0);
  }

  pause(): void {
    this.paused = true;
  }

  resume(): void {
    this.paused = false;
    this.carryOver = Buffer.alloc(0);
  }

  destroy(): void {
    this.porcupine.release();
    this.removeAllListeners();
  }
}
