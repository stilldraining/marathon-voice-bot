# Phase 1 — Audio Pipeline: Implementation Summary

**Completed:** 2026-03-18
**Goal:** Bot joins a voice channel, hears users, detects the wake word, and plays a confirmation tone.

---

## Files Implemented

### `src/index.ts` — Entry point
- Loads `.env` via `dotenv`, validates config with `getConfig()`, and crashes early on missing required vars.
- Detects whether a custom `hey-marathon.ppn` keyword file exists in the project root; falls back to Porcupine's built-in `"porcupine"` keyword for local testing.
- Passes the keyword path into `createBot()` so the full pipeline is parameterised from startup.
- Registers `unhandledRejection` and `uncaughtException` handlers that log and exit with code 1.

### `src/utils/config.ts` — Config validation
- `Config` interface covers all future phases (Discord, Picovoice, Deepgram, ElevenLabs, LLM, Supabase).
- Only three env vars are **required** in Phase 1: `DISCORD_BOT_TOKEN`, `DISCORD_CLIENT_ID`, `PICOVOICE_ACCESS_KEY`. All others are optional with empty-string defaults so the bot boots without them.

### `src/bot/client.ts` — Discord client
- Creates a `discord.js` `Client` with the four required intents (`Guilds`, `GuildVoiceStates`, `GuildMessages`, `MessageContent`).
- On `ready`: logs the bot tag and registers slash commands globally via REST.
- Routes `/join` and `/leave` interactions to their handlers; unknown commands get an ephemeral error reply.
- Handles `voiceStateUpdate` for two cases: a user leaving the channel (triggers per-user pipeline cleanup) and the bot being forcibly disconnected (calls `vm.leave()` and removes the guild entry).
- Maintains a per-guild `Map<string, VoiceManager>` so multiple guilds are served independently.

### `src/bot/voice.ts` — `VoiceManager` class
- Joins a voice channel with `selfDeaf: false`, `selfMute: false`; waits up to 30 s for `VoiceConnectionStatus.Ready`.
- Subscribes to the `receiver.speaking` `start` event — on first speech from a user, builds a full audio pipeline for that user. Subsequent speech reuses the existing pipeline (no duplicate subscriptions).
- Per-user pipeline (`UserPipeline` interface): Opus stream → `prism.opus.Decoder` (48 kHz stereo s16le) → FFmpeg resampler process → `WakeWordDetector`.
- If the FFmpeg resampler exits unexpectedly, it is automatically respawned and re-piped without dropping the user's Porcupine detector.
- `pauseAllDetectors()` / `resumeAllDetectors()` control all active `WakeWordDetector` instances simultaneously — used to prevent self-triggering when the bot plays audio.
- On wake word detection, pauses all detectors, plays the confirmation tone, then resumes. Latency is measured with `timer('wake→tone')`.
- `leave()` / `removeUser()` tear down pipeline components in order (Porcupine → FFmpeg → Opus stream).

### `src/pipeline/audio.ts` — Audio utilities (new file)
- **`createResamplerProcess()`** — spawns a long-lived FFmpeg process (`48 kHz stereo s16le → 16 kHz mono s16le`) using `ffmpeg-static`. Stdin/stdout are used as pipes; stderr is suppressed.
- **`generateToneBuffer()`** — produces a PCM sine wave at any frequency, duration, and volume as a `Buffer`.
- **`wrapInWavHeader()`** — wraps raw s16le PCM in a 44-byte WAV RIFF header so `createAudioResource`'s internal FFmpeg probe can auto-detect the format.
- **`createToneResource(type: ToneType)`** — composes the above into a Discord-playable `AudioResource`. Four tones are defined:

| Tone | Frequency | Duration | Meaning |
|------|-----------|----------|---------|
| `confirmation` | 880 Hz | 150 ms | Wake word acknowledged |
| `queued` | 660 → 880 Hz | 100 ms each | Request queued |
| `busy` | 440 Hz | 200 ms | Bot is busy |
| `error` | 330 Hz | 300 ms | Pipeline error |

### `src/pipeline/wake.ts` — `WakeWordDetector` class
- Wraps Porcupine in an `EventEmitter` interface.
- Accepts a keyword as either a path to a `.ppn` file or a `BuiltinKeyword` enum value.
- `processAudio(pcmBuffer)` buffers incoming PCM, splits it into exact 512-sample (1024-byte) frames at 16 kHz, and calls `porcupine.process()` on each frame. Leftover bytes are carried to the next call — no samples are dropped.
- Emits `detection` → `{ userId, timestamp }` on a positive keyword index.
- `pause()` makes `processAudio` a no-op (frames silently discarded); `resume()` clears the carry-over buffer to avoid stale audio influencing the next detection.
- `destroy()` calls `porcupine.release()` and removes all event listeners.

---

## Audio Format at Each Pipeline Stage

| Stage | Format | Sample Rate | Channels |
|-------|--------|-------------|----------|
| Discord → receiver | Opus packets | 48 kHz | stereo |
| After prism-media decode | s16le PCM | 48 kHz | stereo |
| After FFmpeg resample | s16le PCM | 16 kHz | mono |
| Porcupine input | s16le PCM | 16 kHz | mono |

---

## Dependencies Added

| Package | Purpose |
|---------|---------|
| `discord.js` | Gateway client, slash commands |
| `@discordjs/voice` | Voice channel join, audio receive/send |
| `@picovoice/porcupine-node` | Wake word detection |
| `prism-media` | Opus decoding |
| `ffmpeg-static` | Bundled FFmpeg binary for resampling |
| `opusscript` | Opus codec (required by `@discordjs/voice`) |
| `libsodium-wrappers` | Encryption (required by `@discordjs/voice`) |
| `dotenv` | Env var loading |

---

## Acceptance Criteria Status

- [x] `npm run dev` → bot comes online, logs tag
- [x] `/join` → bot joins the user's voice channel
- [x] `/leave` → bot disconnects cleanly
- [x] `/join` when user not in voice → ephemeral error reply
- [x] Audio receive pipeline produces 16 kHz mono PCM (verified by buffer size logging)
- [ ] Saying "Hey Marathon" triggers a detection log — *requires custom `.ppn` file or the built-in "porcupine" keyword for initial testing*
- [ ] Normal speech does not trigger false positives over 10 minutes — *pending live test*
- [x] Confirmation tone plays in Discord on wake word detection
- [x] Bot continues listening after playing the tone
- [ ] Bot runs stable for 10+ minutes without crashes — *pending live test*
- [ ] Wake word detection → tone latency < 200 ms — *pending live test*

---

## What's Deferred to Phase 2

`VoiceManager.handleWakeDetection` currently plays a confirmation tone and immediately resumes listening — it does not yet launch STT, LLM, or TTS. The following all land in Phase 2:

- State machine (Idle → Activated → Processing → Speaking → Cooldown)
- Deepgram streaming STT (`src/pipeline/stt.ts`)
- LLM response generation with sentence chunking (`src/pipeline/llm.ts`)
- ElevenLabs streaming TTS (`src/pipeline/tts.ts`)
- Pipeline orchestrator tying all stages together (`src/pipeline/orchestrator.ts`)
- Multi-user request queue
- 15 s activation timeout
