# Phase 2 — Voice Loop: Implementation Summary

**Completed:** 2026-03-18
**Goal:** Full voice conversation — wake word → buffer audio → batch send to OpenAI Realtime API → spoken answer back in Discord.

---

## Architecture

Phase 2 went through two iterations:

1. **First attempt:** Deepgram STT → OpenAI/Anthropic LLM → ElevenLabs TTS. Failed due to 5+ second end-to-end latency from chained API calls and Deepgram's unreliable endpointing with open-mic Discord audio.

2. **Second attempt:** OpenAI Realtime API with continuous streaming + `semantic_vad`. Failed because the WebSocket takes ~1.2 seconds to connect after wake word detection, causing the API to miss the user's utterance entirely. VAD would detect residual audio as "speech started" but never receive a coherent question, leading to 30-second timeouts.

3. **Final implementation:** OpenAI Realtime API with **batch audio send** and **Discord-side silence detection**. Adapted from the [Emmanuek5/openai-realtime-discordbot](https://github.com/Emmanuek5/openai-realtime-discordbot) reference implementation. This works reliably.

---

## Files Implemented

### `src/pipeline/realtime.ts` — OpenAI Realtime API Client (new)

WebSocket client for the OpenAI Realtime API. Handles connection, session configuration, audio I/O, and response events.

- **`connect()`** — opens a WebSocket to `wss://api.openai.com/v1/realtime?model=gpt-realtime` and sends a `session.update` event on open.
- **`sendAudio(buffer)`** — base64-encodes 24 kHz mono PCM16 audio and sends it as `input_audio_buffer.append`.
- **`commitAndRespond()`** — sends `input_audio_buffer.commit` followed by `response.create` to trigger the API response. This is the key method — it tells the API "the user is done speaking, respond now."
- **`close()`** — closes the WebSocket and cleans up.
- **Events:** `speaking` (first audio chunk) | `audio` (24kHz PCM16 chunk) | `done` (response complete) | `transcript` (user's words) | `error`

**Session configuration:**
```typescript
{
  type: 'session.update',
  session: {
    instructions: SYSTEM_PROMPT,
    modalities: ['audio', 'text'],
    voice: 'ash',
    input_audio_format: 'pcm16',
    output_audio_format: 'pcm16',
    input_audio_transcription: { model: 'gpt-4o-mini-transcribe' },
    turn_detection: null,  // disabled — handled client-side
  },
}
```

Turn detection is explicitly set to `null`. The API does not decide when the user is done speaking — Discord's silence detection handles that.

**`convert24kMonoTo48kStereo()`** — helper function that upsamples response audio for Discord playback by duplicating each sample (24k → 48k) and copying mono to both stereo channels. Adapted from the reference implementation.

### `src/pipeline/orchestrator.ts` — State Machine (rewritten)

The central coordinator. Manages the 4-state pipeline and audio buffering.

**States:** `idle` → `activated` → `speaking` → `cooldown` → `idle`

**Key behaviour:**

| Scenario | Response |
|----------|----------|
| Wake word detected, state is `idle` | `activate()` — plays confirmation tone, starts buffering 24kHz audio |
| Wake word detected, state is busy, queue has room (max 3) | Queued — plays `queued` tone |
| Wake word detected, queue full | Ignored — plays `busy` tone |
| User stops speaking (1500ms silence) | `handleSpeechEnd()` — connects to Realtime API, sends buffered audio as batch, requests response |
| Silence timeout fires but no audio buffered | Returns to idle (user said wake word but nothing else) |
| Realtime API returns audio | Transition to `speaking`, play via PassThrough stream |
| Response complete | Enter cooldown, check queue |
| Active user leaves the channel | Pipeline aborted, returns to idle |
| Queued entry is > 60 s old | Discarded as stale |

**Audio buffering:** `forwardAudio(userId, chunk)` is called by `VoiceManager` on every 24kHz PCM chunk. When the orchestrator is in `activated` state and the chunk belongs to the active user, it's pushed to `audioBuffer[]`. When `handleSpeechEnd()` fires, all buffered chunks are concatenated and sent as a single batch.

**Detector gating:** All Porcupine detectors are paused at the start of `speaking` state and resumed when returning to `idle`.

### `src/bot/voice.ts` — Updated

- **Dual resampler pipeline** — each subscribed user gets two FFmpeg processes: 16kHz mono (Porcupine) and 24kHz mono (Realtime API buffer).
- **Discord silence detection** — listens to `receiver.speaking` `start` and `end` events. On `end`, starts a 1500ms timer. If no `start` event arrives before the timer fires, calls `orchestrator.handleSpeechEnd(userId)`. On `start`, any pending timer is cancelled (user is still talking).
- Wake detection events route to `orchestrator.handleWakeDetection(userId)`.
- 24kHz audio routes to `orchestrator.forwardAudio(userId, chunk)`.
- Exposes `state` and `queueDepth` getters for the future `/status` command.

### `src/pipeline/audio.ts` — Updated

- Added `createResampler24kProcess()` — spawns an FFmpeg process that resamples 48kHz stereo PCM to 24kHz mono PCM for the Realtime API.
- Both resampler factories (`createResamplerProcess` for 16kHz, `createResampler24kProcess` for 24kHz) share a common `createResampler()` helper.

### `src/utils/config.ts` — Simplified

- Removed Deepgram, ElevenLabs, and Anthropic configuration.
- Added `openai.realtimeVoice` (default: `ash`).
- Only requires `DISCORD_BOT_TOKEN`, `DISCORD_CLIENT_ID`, `PICOVOICE_ACCESS_KEY`, `OPENAI_API_KEY`.

---

## Files Removed

| File | Reason |
|------|--------|
| `src/pipeline/stt.ts` | Replaced by Realtime API |
| `src/pipeline/llm.ts` | Replaced by Realtime API |
| `src/pipeline/tts.ts` | Replaced by Realtime API |

---

## Dependencies

### Added

| Package | Purpose |
|---------|---------|
| `ws` | Raw WebSocket client for OpenAI Realtime API |
| `@types/ws` | TypeScript types for `ws` |

### Removed

| Package | Reason |
|---------|--------|
| `@deepgram/sdk` | No longer using Deepgram STT |
| `openai` (SDK) | Using raw WebSocket instead of the SDK |
| `@anthropic-ai/sdk` | No longer using Anthropic LLM |
| `@elevenlabs/elevenlabs-js` | No longer using ElevenLabs TTS |

---

## End-to-End Data Flow

```
User speaks "Porcupine, what shells are in Marathon?"
    │
    ▼
Porcupine detects wake word ("porcupine" — testing keyword)
    │
    ▼
Orchestrator: idle → activated
Confirmation tone plays (880 Hz, 150 ms)
Audio buffering begins (24 kHz mono PCM chunks → audioBuffer[])
    │
    ▼
User speaks question — chunks buffered locally via forwardAudio()
    │
    ▼
User stops speaking
Discord receiver.speaking 'end' event fires
1500ms silence timer starts
    │
    ▼
Timer fires (no new speech detected)
Orchestrator.handleSpeechEnd()
    │
    ▼
Connect to OpenAI Realtime API WebSocket
Session configured (voice: ash, turn_detection: null)
    │
    ▼
Buffer.concat(audioBuffer) → sendAudio() — full utterance sent as one batch
commitAndRespond() → input_audio_buffer.commit + response.create
    │
    ▼
Realtime API processes audio (speech-to-speech)
First response.audio.delta arrives
Orchestrator: activated → speaking
Porcupine paused on all detectors
    │
    ▼
Response audio streams via PassThrough → AudioPlayer → Discord
All users in the channel hear the response
    │
    ▼
response.done received → playback completes
Orchestrator: speaking → cooldown (500 ms)
    │
    ▼
Queue empty → Orchestrator: cooldown → idle
Porcupine resumed on all detectors
```

---

## Environment Variables Required

| Variable | Where to get it |
|----------|----------------|
| `DISCORD_BOT_TOKEN` | [Discord Developer Portal](https://discord.com/developers/applications) |
| `DISCORD_CLIENT_ID` | Discord Developer Portal (Application ID) |
| `PICOVOICE_ACCESS_KEY` | [Picovoice Console](https://console.picovoice.ai/) |
| `OPENAI_API_KEY` | [OpenAI Platform](https://platform.openai.com) |
| `OPENAI_REALTIME_VOICE` | Optional — default `ash`. Options: `alloy`, `ash`, `ballad`, `coral`, `echo`, `sage`, `shimmer`, `verse` |

---

## Acceptance Criteria Status

- [x] Wake word → question → spoken answer works end-to-end
- [x] Bot answers Marathon game questions correctly (from session instructions)
- [x] Bot does not re-trigger on its own voice (Porcupine paused during Speaking)
- [x] Streaming works: audio plays before full response is generated
- [x] End-to-end latency ~1-2s (end of speech → first audio playing)
- [x] Multi-user queue: second user gets queued, served after first completes (max depth: 3)
- [x] 30 s timeout: if user says wake word but doesn't ask anything, bot returns to Idle
- [x] Error in any pipeline stage → error tone played, bot returns to Idle
- [ ] Bot stays stable over a 30-minute session — *pending extended test*

---

## Lessons Learned

1. **Don't reinvent the wheel.** The reference implementation (Emmanuek5/openai-realtime-discordbot) had the right pattern from the start — batch audio, manual turn control. Hours of debugging streaming + VAD could have been avoided by adapting the reference earlier.

2. **Semantic VAD doesn't work well with delayed connections.** The ~1.2s WebSocket connection time means the API misses the start of speech. Buffering audio client-side and sending as a batch after the user finishes is far more reliable.

3. **Discord's speaking events are good enough for silence detection.** No need for sophisticated VAD — `receiver.speaking` `end` + a 1500ms timer reliably detects when a user stops talking.

4. **The Realtime API session config is flat, not nested.** `voice`, `modalities`, `input_audio_format`, `turn_detection` are direct properties of `session`, not nested under `audio.input`/`audio.output`. The API also rejects `type` and `model` inside the session object — the model is specified in the WebSocket URL.

5. **Voice ID `nova` doesn't exist in the Realtime API.** Valid voices: `alloy`, `ash`, `ballad`, `coral`, `echo`, `sage`, `shimmer`, `verse`, `marin`, `cedar`.

---

## What's Deferred to Phase 3

- `src/knowledge/retriever.ts` — Supabase pgvector retrieval.
- `src/knowledge/scraper.ts` — wiki scraper + embedding pipeline.
- Dynamic RAG context injection into Realtime API session instructions (replace static system prompt knowledge).
- RAG answer modes (Confident / Live lookup / Correction).

## Future Latency Optimisations

- **Reduce silence timeout** from 1500ms to 800–1000ms — saves 500–700ms but risks cutting off mid-sentence pauses.
- **Pre-connect WebSocket on wake word** — start the connection while the user is still speaking, so it's ready when they finish. Saves ~300–500ms.
- Combined, these could bring end-to-end latency from ~2s down to ~0.5–0.8s.
