# Conversational Quality Improvements Summary

**Completed:** 2026-03-19
**Scope:** Improve Relay's interrupt handling and session lifecycle after investigating gaps with ChatGPT's native voice experience.

---

## Background

After Phase 3 and the conversational rearchitecture, Relay worked well but had two gaps:

1. **Interruptions broke conversation history** — when a user interrupted Relay mid-response, playback stopped locally but the API still believed it had delivered the full response. This caused confusion when the user referenced something they never actually heard.
2. **Idle timeout was too long** — the session stayed open for 15 seconds after Relay finished speaking, making it feel sluggish to close.

An attempt was made to switch to `semantic_vad` and a newer nested API format, but both were reverted due to compatibility issues (see "What Was Tried and Reverted" below).

---

## What Shipped

### 1. Conversation Truncation on Barge-in

Implemented `conversation.item.truncate` per OpenAI's Realtime API spec. When the user interrupts:

1. The orchestrator tracks response audio bytes written to the playback stream (`responseAudioBytesPlayed`)
2. On barge-in (local energy detection or server VAD interruption), it calculates `audio_end_ms` from the byte count (24kHz mono PCM16 = 48 bytes/ms)
3. A `conversation.item.truncate` event is sent to the API with the response item ID and the exact millisecond where playback was cut
4. Truncation only fires when `state === 'speaking'` to avoid sending truncate events for already-completed responses

This keeps the model's conversation history aligned with what the user actually heard.

### 2. Idle Timeout Tuned to 3 Seconds

Reduced from 15s to 3s. The timer starts after playback fully drains (all audio has been heard by the user), so 3s is enough for a natural follow-up while keeping sessions from lingering.

### 3. VAD Configuration Infrastructure

Added `VAD_TYPE` and `VAD_EAGERNESS` environment variables for easy experimentation. The default remains `server_vad` (see below), but `semantic_vad` can be tested by setting `VAD_TYPE=semantic_vad` without code changes.

---

## What Was Tried and Reverted

### Semantic VAD
Switched to `semantic_vad` (the same classifier ChatGPT uses). Through Discord's audio pipeline, it took ~10 seconds to detect `speech_stopped` for a short utterance — unusable latency. Root cause: Discord's Opus encoding/decoding and the WebSocket transport add enough jitter and framing artifacts that the semantic classifier can't cleanly detect turn boundaries. Reverted to `server_vad` as default; `semantic_vad` remains available via env var for future testing if the API improves.

### Nested API Format
Attempted migration from the flat `session.update` format to the newer nested `audio.input`/`audio.output` structure (which enables `noise_reduction`). The API rejected `output_modalities` and `type: 'realtime'` as unknown parameters. Reverted to the working flat format. `noise_reduction` was dropped since it requires the nested format.

### Conditional Silence Padding
Initially disabled silence padding for `semantic_vad` (assuming the semantic classifier wouldn't need it). Both VAD modes need continuous audio because Discord stops sending packets during user silence. Re-enabled silence padding unconditionally.

---

## Files Changed

| File | Changes |
|------|---------|
| `src/utils/config.ts` | Added `VadType`, `VadEagerness` types; `vad` config section; idle timeout default changed to 3s |
| `src/pipeline/realtime.ts` | `truncateResponse()` method, response item ID + audio byte tracking, VAD config passthrough |
| `src/pipeline/orchestrator.ts` | `responseAudioBytesPlayed` tracking, `truncateAtCurrentPosition()` (with state guard), unconditional silence padding |
| `docs/specs/SPEC.md` | Updated truncation, VAD config, resolved decisions |
| `docs/specs/SPEC-CONVERSATIONAL.md` | Marked as superseded |

---

## Environment Variables

| Variable | Default | Purpose |
|----------|---------|---------|
| `VAD_TYPE` | `server_vad` | Turn detection mode (`semantic_vad` or `server_vad`) |
| `VAD_EAGERNESS` | `medium` | Semantic VAD eagerness: `low`, `medium`, `high`, `auto` |
| `IDLE_TIMEOUT_MS` | `3000` | Session idle timeout after playback drains |

---

## Current State

- `server_vad` with 400ms silence, threshold 0.5 — reliable through Discord
- Accurate `conversation.item.truncate` on interruptions — model history matches what user heard
- 3s idle timeout — snappy session closure after follow-up window
- Local barge-in (RMS energy ≥ 600) — instant playback stop
- Silence padding always on — continuous audio flow for VAD
- Conversation summarization — long conversations compressed via `gpt-4o-mini`
- Rate limit retry — 15s backoff on TPM exhaustion (upgrade to Tier 2 recommended)
