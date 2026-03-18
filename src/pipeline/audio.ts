import { spawn, ChildProcess } from 'child_process';
import { PassThrough } from 'stream';
import { createAudioResource } from '@discordjs/voice';
import { log } from '../utils/logger';

const ffmpegPath: string = require('ffmpeg-static');

/**
 * Spawns a long-lived FFmpeg process that resamples
 * 48 kHz stereo s16le PCM → target rate mono s16le PCM.
 */
function createResampler(targetRate: number, label: string): ChildProcess {
  const proc = spawn(ffmpegPath, [
    '-f', 's16le',
    '-ar', '48000',
    '-ac', '2',
    '-i', 'pipe:0',
    '-f', 's16le',
    '-ar', String(targetRate),
    '-ac', '1',
    'pipe:1',
  ], {
    stdio: ['pipe', 'pipe', 'ignore'],
  });

  proc.on('error', (err) => {
    log('audio', `FFmpeg ${label} error: ${err.message}`);
  });

  proc.on('exit', (code) => {
    if (code !== 0 && code !== null) {
      log('audio', `FFmpeg ${label} exited with code ${code}`);
    }
  });

  return proc;
}

/** 48 kHz stereo → 16 kHz mono (for Porcupine wake word) */
export function createResamplerProcess(): ChildProcess {
  return createResampler(16000, 'resampler-16k');
}

/** 48 kHz stereo → 24 kHz mono (for OpenAI Realtime API) */
export function createResampler24kProcess(): ChildProcess {
  return createResampler(24000, 'resampler-24k');
}

const TONE_SAMPLE_RATE = 48000;
const TONE_CHANNELS = 2;
const BYTES_PER_SAMPLE = 2;

/**
 * Generates a PCM sine wave tone as a Buffer.
 * Output: 48 kHz stereo s16le PCM.
 */
function generateToneBuffer(
  frequency: number,
  durationMs: number,
  volume: number = 0.3,
): Buffer {
  const totalSamples = Math.floor(TONE_SAMPLE_RATE * (durationMs / 1000));
  const buf = Buffer.alloc(totalSamples * TONE_CHANNELS * BYTES_PER_SAMPLE);

  for (let i = 0; i < totalSamples; i++) {
    const t = i / TONE_SAMPLE_RATE;
    const value = Math.round(Math.sin(2 * Math.PI * frequency * t) * 32767 * volume);
    const offset = i * TONE_CHANNELS * BYTES_PER_SAMPLE;
    buf.writeInt16LE(value, offset);         // left
    buf.writeInt16LE(value, offset + 2);     // right
  }

  return buf;
}

/**
 * Wraps raw s16le PCM data in a WAV header so createAudioResource
 * (and its internal FFmpeg probe) can auto-detect the format.
 */
function wrapInWavHeader(pcm: Buffer, sampleRate: number, channels: number): Buffer {
  const byteRate = sampleRate * channels * BYTES_PER_SAMPLE;
  const blockAlign = channels * BYTES_PER_SAMPLE;
  const header = Buffer.alloc(44);

  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);             // subchunk1 size
  header.writeUInt16LE(1, 20);              // PCM format
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(16, 34);             // bits per sample
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);

  return Buffer.concat([header, pcm]);
}

export type ToneType = 'confirmation' | 'queued' | 'busy' | 'error';

const TONE_SPECS: Record<ToneType, { segments: Array<{ freq: number; ms: number }>; volume: number }> = {
  confirmation: { segments: [{ freq: 880, ms: 150 }], volume: 0.3 },
  queued:       { segments: [{ freq: 660, ms: 100 }, { freq: 880, ms: 100 }], volume: 0.3 },
  busy:         { segments: [{ freq: 440, ms: 200 }], volume: 0.25 },
  error:        { segments: [{ freq: 330, ms: 300 }], volume: 0.25 },
};

/**
 * Creates a Discord-playable AudioResource from a generated tone.
 * Wraps the PCM in a WAV container so FFmpeg auto-detection works.
 */
export function createToneResource(type: ToneType) {
  const spec = TONE_SPECS[type];
  const buffers = spec.segments.map(s => generateToneBuffer(s.freq, s.ms, spec.volume));
  const pcm = Buffer.concat(buffers);
  const wav = wrapInWavHeader(pcm, TONE_SAMPLE_RATE, TONE_CHANNELS);

  const stream = new PassThrough();
  stream.end(wav);

  return createAudioResource(stream);
}
