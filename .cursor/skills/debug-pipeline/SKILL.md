---
name: debug-pipeline
description: Use when debugging audio pipeline issues — wake word not detecting, STT not transcribing, TTS not playing, or latency problems.
---

# Debug Pipeline

## Wake word not detecting

1. Check audio format reaching Porcupine: must be 16kHz mono s16le
2. Check frame size: must be exactly 512 samples per `porcupine.process()` call
3. Log raw PCM values — if all zeros, the resample pipe is broken
4. Try a built-in keyword first ("porcupine", "alexa") before custom .ppn
5. Check `PICOVOICE_ACCESS_KEY` is set and valid

## STT not transcribing

1. Check Deepgram WebSocket connection state
2. Verify audio format matches what Deepgram expects
3. Enable `interim_results: true` to see partial transcripts
4. Check `endpointing` value — too low cuts off speech, too high adds latency
5. Log audio buffer sizes being sent — too small or too large chunks cause issues

## TTS not playing in Discord

1. Check ElevenLabs response format matches what `createAudioResource` expects
2. Verify AudioPlayer state — is it already playing something?
3. Check voice connection state — still connected?
4. Log audio chunk sizes from ElevenLabs — empty chunks indicate API issues

## Latency diagnosis

Time each stage independently:
```typescript
const t0 = performance.now();
// ... stage ...
console.log(`[stage-name] ${(performance.now() - t0).toFixed(0)}ms`);
```

Acceptable targets:
- Wake word: <20ms
- STT (end of speech to transcript): <400ms
- LLM (first token): <500ms
- TTS (first byte): <150ms
- Discord playback start: <100ms
- Total E2E: <1500ms
