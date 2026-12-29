# Marathon Voice Bot — Architecture Overview

A Discord voice bot for the game *Marathon* — users say a wake word ("Hey Relay") and have real-time voice conversations about the game. It uses OpenAI's Realtime API for speech-to-speech interaction and a Supabase knowledge base for game-specific answers.

## High-Level Architecture

```
Discord Voice Channel
  ↓ Opus audio (48kHz stereo)
  ↓ decoded via prism-media
  ├── FFmpeg → 16kHz mono → Porcupine wake word detection
  └── FFmpeg → 24kHz mono → OpenAI Realtime API (WebSocket)
                                  ↓
                            Response audio (24kHz mono)
                                  ↓
                            Convert to 48kHz stereo
                                  ↓
                            Discord AudioPlayer → user hears response
```

## Key Components

| Directory | Purpose |
|-----------|---------|
| `src/bot/` | Discord client, slash commands (`/join`, `/leave`, `/status`, `/scrape`), voice connection & per-user audio resampling |
| `src/pipeline/` | State machine orchestrator, OpenAI Realtime WebSocket session, FFmpeg audio utils, Porcupine wake word |
| `src/knowledge/` | System prompt (45KB), hybrid vector+BM25 retrieval via Supabase, scrapers (wiki, Reddit, RPS, guides) |
| `src/utils/` | Config/env validation, structured logger with latency tracking, usage recording |

## State Machine (orchestrator.ts)

```
Idle → [wake word] → Connecting → [WS open] → Active → [first audio delta] → Speaking
                                                  ↑                              ↓
                                                  └── [response.done / barge-in] ┘
                                                  ↓
                                          [3s idle] → Idle
```

Multi-user: if someone else says the wake word while a session is active, they get queued (max 3) or preempt the current user.

---

## OpenAI Realtime API — Deep Dive

### Connection

WebSocket to `wss://api.openai.com/v1/realtime?model=gpt-realtime` with `Authorization: Bearer <key>` and `OpenAI-Beta: realtime=v1` headers. 10-second connection timeout, max 55-minute sessions.

### Session Configuration

Sent immediately after connection via `session.update`:

- **Modalities:** `['audio', 'text']`
- **Audio format:** `pcm16` in both directions (24kHz mono)
- **Voice:** `ash` (configurable)
- **Max response tokens:** `200` — forces concise answers
- **Transcription:** `gpt-4o-mini-transcribe` (lightweight)
- **Turn detection:** `server_vad` (energy-based) or `semantic_vad` (ML-based), with `create_response: true` and `interrupt_response: true`
- **Tools:** 4 function-calling tools (knowledge search, live search, save correction, end conversation)

### Audio Streaming

Audio flows continuously — every chunk from the FFmpeg 24kHz resampler is immediately sent as:

```json
{ "type": "input_audio_buffer.append", "audio": "<base64 PCM16>" }
```

**Silence padding** is critical: Discord only sends audio when someone is speaking, but the Realtime API's VAD needs continuous input to detect turn boundaries. So every 20ms, if no real audio has arrived for 80ms, a 10ms silence frame (480 zero bytes) is sent.

### Response Flow

1. VAD detects end of speech → API auto-commits the audio buffer and generates a response
2. `response.audio.delta` events stream base64 PCM16 chunks back
3. Each chunk is decoded, converted from 24kHz mono → 48kHz stereo (sample duplication), and piped to a `PassThrough` stream feeding Discord's `AudioPlayer`
4. `response.audio.done` signals all audio has been sent
5. `response.done` signals the turn is complete — state returns to Active, idle timer restarts

### Barge-In (Interruption)

Two layers:

1. **Server-side:** VAD detects new speech during response → API cancels the in-flight response automatically (`interrupt_response: true`)
2. **Local (orchestrator):** While in `Speaking` state, incoming user audio RMS energy is monitored. If it exceeds threshold (600), a `conversation.item.truncate` message is sent to the API marking exactly where playback was interrupted (calculated from bytes played / 48 bytes/ms), and a `response.cancel` + `output_audio_buffer.clear` follows

### Function Calling

When the model decides to call a tool, `response.function_call_arguments.done` fires with the tool name and JSON args. The orchestrator:

1. Executes the tool (e.g., Supabase hybrid search, Tavily web search)
2. Sends the result back via `conversation.item.create` with `type: 'function_call_output'`
3. Immediately sends `response.create` to get the model to speak the answer

### Tools

| Tool | Purpose |
|------|---------|
| `search_game_knowledge` | Query Supabase knowledge base (hybrid vector + BM25 search) |
| `search_live_info` | Web search via Tavily API (1-hour TTL cache) |
| `save_correction` | Record when the bot was wrong, so corrections take priority in future retrieval |
| `end_conversation` | Dismiss the bot, return to idle |

### Context Compression

Conversation item IDs are tracked. When token count approaches 15,000, older turns are summarized via `gpt-4o-mini`, old items are deleted via `conversation.item.delete`, and a summary is injected as a system message — keeping the session within limits.

### Audio Format Conversion

The 24kHz mono → 48kHz stereo conversion is done in pure TypeScript (no FFmpeg): each input sample is written to both L and R channels, and duplicated to double the sample rate.

---

## Knowledge Pipeline

### Ingestion

Scrapers (wiki, Reddit, RPS, guides) → chunk with overlap (max 500 tokens, 100 overlap) → convert to Q&A pairs via `gpt-4o-mini` → embed with `text-embedding-3-small` → store in Supabase.

### Retrieval

1. Embed query with `text-embedding-3-small`
2. Detect query type (weapon/runner/map/quest/lore/mechanic)
3. Hybrid search via Supabase RPC (`hybrid_search`) — vector similarity + BM25 text matching, top 3 results
4. Fetch relevant past corrections (highest priority)
5. Format as plain text for the model context

### Content Sources

| Scraper | Source | Notes |
|---------|--------|-------|
| Wiki | `marathonthegame.fandom.com` | MediaWiki API, incremental or full |
| Reddit | `r/Marathon` | Top posts by score, includes comments |
| RPS | RockPaperShotgun articles | Hardcoded article list |
| Guides | Third-party guide sites | Playwright-based |

---

## Audio Pipeline (voice.ts)

Per-user dual resampler setup:

1. **Opus decode** — Discord sends Opus at 48kHz stereo; decoded via resilient prism-media wrapper (drops malformed packets silently)
2. **FFmpeg → 16kHz mono** — Fed to Porcupine wake word detector
3. **FFmpeg → 24kHz mono** — Streamed continuously to the Realtime API

Both FFmpeg processes auto-respawn on crash.

### Tone Generation (audio.ts)

| Tone | Meaning | Spec |
|------|---------|------|
| Confirmation | Wake word detected, starting session | 880Hz, 150ms |
| Queued | Added to queue while another user is active | 660Hz→880Hz, 100ms each |
| Busy | Queue full | 440Hz, 200ms |
| Error | Something went wrong | 330Hz, 300ms |

---

## Configuration

### Required Environment Variables

- `DISCORD_BOT_TOKEN`, `DISCORD_CLIENT_ID` — Discord authentication
- `PICOVOICE_ACCESS_KEY` — Wake word detection
- `OPENAI_API_KEY` — Realtime API + embeddings
- `SUPABASE_URL`, `SUPABASE_SECRET_KEY` — Knowledge base

### Optional

| Variable | Default | Purpose |
|----------|---------|---------|
| `OPENAI_REALTIME_VOICE` | `ash` | Response voice |
| `TAVILY_API_KEY` | — | Live web search |
| `IDLE_TIMEOUT_MS` | `8000` | Session idle timeout |
| `VAD_TYPE` | `server_vad` | Turn detection mode |
| `VAD_EAGERNESS` | `medium` | Semantic VAD eagerness |
| `LOG_LEVEL` | `info` | Logging verbosity |

---

## Deployment

- **Dockerfile:** Multi-stage build (node:20-slim), `npm ci` for both build and runtime stages
- **Railway:** `railway.json` with `ALWAYS` restart policy, max 5 retries
- **Slash commands:** Registered globally via Discord REST API on startup
