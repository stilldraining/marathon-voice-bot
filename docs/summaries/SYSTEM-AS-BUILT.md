# Relay — System As Built

**Created:** 2026-03-19  
**Status:** Feature-complete (v1). Deployed to Railway. Pending Linux `.ppn` for cloud wake word.  
**Supersedes:** `docs/briefs/BRIEF.md` (original spec), `docs/summaries/RELAY-OVERVIEW.md` (plain-English overview)

---

## What Was Built

Relay is a Discord voice bot that joins a voice channel, listens for "Hey Relay", and answers questions about the game Marathon by voice — in real time, while you're in-game.

The original brief described a multi-vendor pipeline: Porcupine → Deepgram STT → Claude/GPT-4o-mini → ElevenLabs TTS. **That architecture was built and abandoned.** Chained API calls produced 5+ seconds of end-to-end latency. Deepgram's endpointing was unreliable with open-mic Discord audio.

The system that shipped uses the **OpenAI Realtime API** — a single persistent WebSocket that handles speech-to-speech natively. There is no explicit STT → text → TTS round trip. This was the correct call: latency is ~1–2 seconds, and the conversational experience (follow-ups, barge-in, interruption) is much more natural than a turn-by-turn pipeline would have been.

---

## Architecture

```
Discord Voice Channel (per-user Opus stream)
  │
  ▼
@discordjs/voice (selfDeaf: false)
  │
  ▼
prism-media Opus Decoder (48kHz stereo s16le PCM)
  │
  ├──► FFmpeg: resample to 16kHz mono
  │         │
  │         ▼
  │    Picovoice Porcupine (in-process, <20ms)
  │    Wake word: "Hey Relay" (.ppn file)
  │         │
  │    [wake word detected]
  │         │
  │         ▼
  │    Orchestrator: idle → connecting
  │    WebSocket opens to OpenAI Realtime API
  │
  └──► FFmpeg: resample to 24kHz mono
            │
            ▼
      OpenAI Realtime API (gpt-realtime, WebSocket)
      ├── server_vad: detects speech start/stop
      ├── Silence padding: 10ms zero-frames @ 20ms intervals (Discord stops sending during silence)
      ├── Tool calling: search_game_knowledge / search_live_info / save_correction / end_conversation
      └── Response audio (24kHz mono PCM16)
            │
            ▼
      convert24kMonoTo48kStereo (upsample + stereo copy)
            │
            ▼
      @discordjs/voice AudioPlayer → Discord Voice Channel
```

### Audio Format at Each Stage

| Stage | Format | Rate | Channels |
|-------|--------|------|----------|
| Discord receiver | Opus packets | 48kHz | stereo |
| After prism-media | s16le PCM | 48kHz | stereo |
| To Porcupine | s16le PCM | 16kHz | mono |
| To Realtime API | s16le PCM | 24kHz | mono |
| From Realtime API | s16le PCM | 24kHz | mono |
| To Discord player | s16le PCM | 48kHz | stereo |

Each user in the channel gets their own dual-resampler pipeline (16kHz + 24kHz) and their own Porcupine instance.

---

## Pipeline States

```
idle
  │  (wake word detected)
  ▼
connecting  ← WebSocket opening, system prompt injecting
  │  (connected)
  ▼
active  ← audio streaming continuously to API, server_vad listening
  │  (API starts sending response audio)
  ▼
speaking  ← response audio playing to Discord channel
  │  (response complete OR barge-in)
  ▼
active  ← idle timer running (3s default)
  │  (idle timeout fires)
  ▼
idle
```

**Multi-user queue** — if a second user says the wake word while a session is active, they are queued (max depth: 3) and served after the current session ends. A queued tone plays (660→880Hz). If the queue is full, a busy tone plays (440Hz) and the request is dropped.

**Barge-in** — if the user speaks while Relay is talking, local RMS energy detection (threshold ≥ 600) stops the AudioPlayer immediately. A `conversation.item.truncate` event is sent to the API with the exact millisecond where playback was cut, keeping the model's history aligned with what the user actually heard.

**Silence padding** — Discord stops sending Opus packets when the user is silent. Both `server_vad` and `semantic_vad` need continuous audio to detect speech boundaries. An interval sends 10ms zero-filled PCM frames every 20ms when no real audio has arrived for 80ms.

**Session idle timeout** — after the response finishes playing, a 3-second timer runs. If the user speaks within that window, the session stays open (follow-up question handled). If not, the WebSocket closes and the bot returns to idle. The next "Hey Relay" starts a fresh session.

**Context compression** — when cumulative token count in a session exceeds 15,000, the orchestrator summarises the conversation so far using `gpt-4o-mini` and prunes old conversation items, keeping the last 4. This prevents hitting the API's context limit during long conversations.

---

## Session Lifecycle in Detail

1. `/join` — bot joins the user's voice channel. Per-user pipelines are built lazily on first speech.
2. Porcupine listens on all active user streams at zero API cost.
3. "Hey Relay" → detection event → confirmation tone (880Hz, 150ms) → orchestrator transitions `idle → connecting`.
4. WebSocket opens to `wss://api.openai.com/v1/realtime?model=gpt-realtime`. Session is configured with the system prompt, tools, voice, and VAD settings.
5. Audio flows continuously: 24kHz mono PCM16 chunks forwarded to the API via `input_audio_buffer.append`. Silence frames are interleaved when Discord stops sending.
6. `server_vad` detects speech end → fires response. Response audio chunks (`response.audio.delta`) arrive as 24kHz PCM16, upsampled to 48kHz stereo and played via Discord AudioPlayer.
7. If the model needs game knowledge, it calls `search_game_knowledge`. The orchestrator embeds the query, runs hybrid search against Supabase, formats results, and returns them as a tool result. The model speaks the grounded answer.
8. If the query is meta/dynamic, the model calls `search_live_info`. Tavily returns live web results from scoped Marathon domains. The model answers from those.
9. User interrupts → local barge-in stops playback, `conversation.item.truncate` sent to API.
10. "Shut up" / "stop talking" → model calls `end_conversation` → session closes immediately, no goodbye.
11. After 3s of silence post-response, session closes. Next "Hey Relay" starts fresh.

---

## Knowledge Architecture

Relay's knowledge is a three-layer stack, tried in order of speed:

### Layer 1 — System Prompt (always-on, ~12,000 tokens)

Every session opens with a pre-generated system prompt baked into the codebase (`src/knowledge/system-prompt.ts`). Generated by `npm run generate-prompt` from the full knowledge base.

Contains:
- All 7 shells with archetypes, core tiers, and key stats
- All 6 factions with lore, territory, and Priority Contracts
- All 28 weapons ranked with meta notes
- All 4 maps with zone names and extraction points
- Core mechanics: extraction loop, salvage, implants, loadout system
- Community meta: top Reddit posts (100+ upvotes) framed as community sentiment
- Conversation rules and tool usage instructions

**Latency: instant** — no API call. Relay answers from this directly for common questions.

### Layer 2 — Supabase Vector Database (hybrid search)

When the system prompt isn't specific enough, the model calls `search_game_knowledge`. The query is embedded with `text-embedding-3-small` (1536 dims), and a `hybrid_search` Postgres RPC runs:
- **Vector similarity** — pgvector cosine distance (semantic matching)
- **Full-text search** — Postgres `tsvector` with BM25-style ranking (exact term matching)
- **Reciprocal Rank Fusion (RRF)** — merges both result lists into a single ranked set

Intent detection pre-filters by chunk type (weapon / runner / map / quest / lore / mechanic) before the vector comparison, narrowing the search space and improving precision.

Top 3 matching chunks are returned. A parallel query checks the `corrections` table for any verified past corrections matching the topic — these are prepended with priority (`⚠ CORRECTION: Previously said X — verified answer: Y`).

**Latency: ~1–2s** (embed + RPC + format).

**Current knowledge base:**

| Source | Chunks | Notes |
|--------|--------|-------|
| Fandom wiki | 350 | `action=parse` + Cheerio; section-aware chunking |
| Reddit r/Marathon | 105 | Posts 50+ upvotes, comments 10+ upvotes |
| Rock Paper Shotgun | 97 | 9 Marathon guide articles |
| marathon-guide.com | 3 | Playwright scraper; limited due to React SPA routing |
| Curated | 1 | Hand-written for pages with complex tabber layouts |
| **Total** | **556** | All stored as Q&A pairs, not raw prose |

**Q&A format** — all chunks are converted to Q&A pairs at scrape time via `convertChunksToQA()` using `gpt-4o-mini`. This directly shapes response format: retrieving `Q: Where does salvage spawn? A: Greenhouse zone, Cargo Bay, Reactor warehouses.` produces a shorter answer than retrieving a prose paragraph describing salvage.

### Layer 3 — Tavily Live Web Search (on-demand)

For meta/dynamic questions — patch notes, current tier lists, balance changes, "is X still broken?" — the model calls `search_live_info`. Tavily searches across scoped Marathon domains:

- `marathonthegame.fandom.com`
- `reddit.com/r/marathon`
- `www.bungie.net`
- `shatteredvault.com`
- `pcgamer.com` / `ign.com`

Results are cached in-process (1-hour TTL, max 100 entries). The model is instructed to fall through from Layer 2 to Layer 3 automatically if Layer 2 returns nothing useful.

**Latency: ~2–3s.**

---

## Corrections System

When a user challenges an answer ("are you sure?", "that's wrong"), Relay:
1. Searches the knowledge base to verify
2. If KB contradicts the original answer: calls `save_correction` → inserts into Supabase `corrections` table → gives corrected answer
3. If KB confirms the original was right: tells the user

Relay does not trust user corrections blindly — only KB-verified corrections are persisted. Verified corrections are injected with priority into all future relevant searches.

---

## Conversational Behaviour

**Role frame** — Relay is a "real-time game lookup tool", not a voice assistant. A tool returns data; an assistant explains. This shapes what the model treats as a successful response.

**Depth matching:**
- "Which shells are there?" → names only
- "Tell me about Assassin" → one-line summary + offer to go deeper
- "How does Shadow Dive work?" → one sentence, directly

**No lists or bullets** — everything is spoken audio.

**Specificity over vagueness** — always give concrete names. Never "try high-tier areas" when you can say "try the Greenhouse on Perimeter."

**Source hierarchy:**
1. System prompt — answer directly
2. Knowledge base — search when unsure or topic not covered
3. Live web — for anything that changes
4. OpenAI training data — **explicitly not trusted** for Marathon

**Tool preamble** — "Checking that." or "One sec." plays before a tool call so the user hears something during the lookup pause.

**Hard stop** — "shut up" / "stop" / "be quiet" triggers `end_conversation` immediately. No goodbye.

**Token cap** — `max_response_output_tokens: 200` (≈ 45–60 seconds of speech) as a safety net against verbose responses.

---

## Discord Commands

| Command | Description |
|---------|-------------|
| `/join` | Bot joins the caller's voice channel |
| `/leave` | Bot disconnects |
| `/status` | Shows: uptime, pipeline state, queue depth, active user, session tokens, E2E latency stats (avg/p50/p95), usage summary (queries, tools used, unique users) |
| `/scrape` | Triggers incremental knowledge base refresh (wiki pages changed in last 2h + prompts a prompt regeneration). No SSH needed. |

---

## Knowledge Pipeline Commands

```bash
# Full refresh (all sources)
npm run scrape              # Fandom wiki
npm run scrape:rps          # Rock Paper Shotgun guides
npm run scrape:reddit       # r/Marathon top posts + comments
npm run scrape:guide        # marathon-guide.com
npm run generate-prompt     # Rebuild system prompt from all sources

# Weekly incremental
npm run scrape -- --incremental      # Wiki: only pages changed since last run
npm run scrape:reddit -- --recent    # Reddit: past week's top posts only
npm run generate-prompt
```

---

## Deployment

**Platform:** Railway (config-as-code via `railway.json`)  
**Restart policy:** Always, max 5 retries  
**Container:** Multi-stage Docker build (`node:20-slim` builder → runner)

**Current limitation:** The Railway deployment uses a Linux container. The Porcupine wake word model (`.ppn`) must be trained for Linux at [console.picovoice.ai](https://console.picovoice.ai). Until that's done, the cloud deployment falls back to the built-in "porcupine" keyword for testing, or wake word detection is skipped.

**Environment variables:**

| Variable | Required | Notes |
|----------|----------|-------|
| `DISCORD_BOT_TOKEN` | Yes | |
| `DISCORD_CLIENT_ID` | Yes | |
| `PICOVOICE_ACCESS_KEY` | Yes | |
| `OPENAI_API_KEY` | Yes | |
| `SUPABASE_URL` | Yes (for KB) | Without this, bot uses static system prompt only |
| `SUPABASE_SECRET_KEY` | Yes (for KB) | |
| `TAVILY_API_KEY` | No | Without this, live search tool is not registered |
| `OPENAI_REALTIME_VOICE` | No | Default: `ash`. Options: `alloy`, `ash`, `ballad`, `coral`, `echo`, `sage`, `shimmer`, `verse` |
| `VAD_TYPE` | No | Default: `server_vad`. Options: `server_vad`, `semantic_vad` |
| `VAD_EAGERNESS` | No | Default: `medium`. Only used when `VAD_TYPE=semantic_vad` |
| `IDLE_TIMEOUT_MS` | No | Default: `3000` |
| `LOG_LEVEL` | No | Default: `info`. Options: `debug`, `info`, `warn`, `error` |

---

## Memory: What Persists vs What Doesn't

| What | Where | Survives restart? | Survives session end? |
|------|-------|-------------------|-----------------------|
| Game knowledge (wiki, Reddit, RPS) | Supabase `wiki_chunks` | Yes | Yes |
| Verified corrections | Supabase `corrections` | Yes | Yes |
| System prompt | Codebase (`system-prompt.ts`) | Yes | Yes (re-injected each session) |
| Wake word model | `.ppn` file on disk | Yes | Yes |
| Conversation history | OpenAI Realtime API (in-session only) | No | No |
| Live search cache | In-process memory | No | No |
| Usage stats | In-process memory | No | No |

---

## Known Limitations

**No cross-session memory** — every "Hey Relay" starts a blank session. The bot cannot recall "last time we talked about Thief builds." Fundamental constraint of the current architecture.

**Rate limiting** — on OpenAI Tier 1 (40k TPM), rapid or complex conversations involving multiple tool calls can hit limits and cause 10–15 second pauses. Upgrading to Tier 2 (450k TPM, requires $50 spend on platform) eliminates this in practice.

**Linux `.ppn` not yet trained** — cloud deployment doesn't have a Linux-compatible wake word file. Local development uses the built-in "porcupine" keyword or a macOS `.ppn`.

**marathon-guide.com scraper is limited** — the site is a React SPA with client-side routing; only 3 chunks extracted. Can be improved later.

**Reddit noise** — community opinion is in the knowledge base. Filtered by score (50+ upvotes for posts, 10+ for comments), but it's not authoritative game data. System prompt frames it as "the community generally thinks..."

---

## What's Not Built

These items were identified in the original briefs and research but have not been implemented:

| Item | Notes |
|------|-------|
| **Incremental cron updates** | The scraper supports `--incremental` manually and via `/scrape`, but there is no scheduled background job polling MediaWiki `recentchanges`. Would need a cron or Railway scheduled service. |
| **YouTube transcripts** | Identified in knowledge-pipeline-v2-BRIEF.md. `yt-dlp` or `youtube-transcript-api` approach documented but not built. |
| **Bungie patch notes** | `help.marathonthegame.com` (Zendesk) and Shattered Vault were researched as sources. Not scraped. Currently covered by Tavily live search instead. |
| **`/search` slash command** | Text-based knowledge base search as a Discord embed. Planned as a "product feature" in the v2 knowledge brief. Not built. |
| **Multi-server scaling** | Currently single-process. Railway deployment serves one bot instance. No sharding. |
| **Dashboard** | Read-only web dashboard showing chunk stats, scrape timestamps, usage. Not built. |
| **Monetisation infrastructure** | Per-server subscriptions, usage billing. Not built. |
| **Other game knowledge bases** | Architecture is domain-agnostic, but only Marathon is implemented. |
| **Multiple voice options** | Voice is configurable via env var but not per-user or per-server. No voice selection UI. |
| **Conversation memory across sessions** | Would require persisting transcripts or summaries to Supabase. Not built. |

---

## Build History

| Phase | What | Status |
|-------|------|--------|
| Phase 1 | Audio pipeline — Discord receive, Opus decode, FFmpeg resample, Porcupine wake word, tone playback | Complete |
| Phase 2 | Voice loop — OpenAI Realtime API, batch audio send, Discord silence detection, multi-user queue | Complete |
| Conversational rearchitecture | Persistent streaming sessions, `server_vad`, follow-ups, barge-in, dismissal, silence padding | Complete |
| Phase 3 | Knowledge layer — wiki scraper, pgvector, function calling | Complete |
| Knowledge Pipeline v2 | Three-tier architecture, Cheerio scraper, hybrid search (RRF), Tavily, Q&A chunks, fat system prompt | Complete |
| Corrections system | `corrections` table, `save_correction` tool, source trust hierarchy | Complete |
| Conversational quality | Truncation on barge-in, VAD tuning, context compression | Complete |
| Knowledge expansion | Reddit scraper, RPS scraper, guide scraper, 556-chunk knowledge base | Complete |
| Conciseness | System prompt rewrite (lookup tool framing), Q&A pipeline, 200-token cap | Complete |
| Phase 4 | Structured logger, `/status` command, voice disconnection recovery, Dockerfile | Complete |
| Phase 5 | Railway deployment, usage tracking, `/scrape` command | Complete |

---

*Document compiled 2026-03-19 from phase summaries and codebase review.*
