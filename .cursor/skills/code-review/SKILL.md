---
name: code-review
description: Use when reviewing code, checking a PR, or auditing existing files.
---

# Code Review

Review code against this checklist. Report by severity: **Critical** (must fix), **Issue** (should fix), **Suggestion** (consider).

## Checklist

### TypeScript
- No `any` types — everything typed
- Async/await used correctly — no unhandled promises
- No floating promises (missing `await` or `.catch()`)
- Errors caught and handled — never swallowed silently

### Audio Pipeline
- Audio formats correct at each stage (sample rate, channels, bit depth)
- Streams properly piped and cleaned up — no memory leaks
- FFmpeg processes spawned correctly and killed on cleanup
- Porcupine frames exactly 512 samples

### Streaming
- LLM responses streamed token-by-token, not buffered
- TTS called per-sentence, not waiting for full LLM response
- Discord audio resources created from streams, not buffers where possible

### Security
- No API keys hardcoded — all from process.env
- .env in .gitignore
- No secrets logged to console
- Bot token never exposed

### Discord
- Voice connections cleaned up on disconnect
- Audio subscriptions cleaned up when users leave
- Slash commands registered correctly
- Error states don't crash the bot process

### Resource Management
- WebSocket connections reused (Deepgram, ElevenLabs)
- FFmpeg processes reused, not spawned per-utterance
- Porcupine instance created once, not per-detection
- Memory: no accumulating buffers that never get freed
