# Marathon Voice Bot — Technical Specification

**Created:** 2026-03-18
**Updated:** 2026-03-19 — Phase 3 complete, conversational quality improvements (truncation on barge-in, VAD config, idle timeout tuning)
**Status:** Active — heading into Phase 4
**Brief:** `BRIEF.md` | **Research:** `RESEARCH.md` | **Setup:** `GET-STARTED.md`

---

## 1. System Overview

A Node.js + TypeScript Discord bot that joins a voice channel, listens for the wake word "Hey Relay," and uses the OpenAI Realtime API for persistent, conversational speech-to-speech interaction about the game Marathon (Bungie, 2026). The architecture uses a per-user dual-resampler audio pipeline feeding both a local wake word detector and a continuous audio stream to the Realtime API. Audio flows to the API at all times during an active session — the API's `server_vad` (configurable via `VAD_TYPE` env var) handles turn detection, response generation, and interruption automatically.

```
Discord Voice Channel
  │
  ▼ [per-user Opus stream, selfDeaf: false]
@discordjs/voice receiver
  │
  ▼ [48 kHz stereo s16le PCM]
prism-media OpusDecoder (ResilientOpusDecoder wrapper)
  │
  ├──► FFmpeg 16 kHz mono ──► Porcupine Wake Word ("Hey Relay")
  │                                  │
  │                             [detection event]
  │                                  │
  │                                  ▼
  │                            Transition → Connecting
  │                            Open Realtime API WebSocket
  │                            Confirmation tone plays
  │                                  │
  └──► FFmpeg 24 kHz mono ──► Orchestrator.forwardAudio()
                                     │
                                     ▼ [continuous streaming]
                              OpenAI Realtime API (server_vad)
                                     │
                              ┌──────┴──────┐
                              │  server_vad │
                              │  detects    │
                              │  speech     │
                              │  boundaries │
                              └──────┬──────┘
                                     │
                         ┌───────────┼───────────────┐
                         ▼           ▼               ▼
                    speech_stopped  speech_started   function_call
                    → auto-commit   (during response)  → search_game_knowledge
                    → auto-respond  → auto-cancel      → search_live_info
                         │           → barge-in         → end_conversation
                         ▼
                    Response audio (24 kHz mono PCM16)
                         │
                         ▼
                    convert24kMonoTo48kStereo()
                         │
                         ▼
                    createAudioResource(PassThrough, StreamType.Raw)
                         │
                         ▼
                    @discordjs/voice AudioPlayer → Discord
```

**Silence padding:** Discord only sends Opus packets during voice activity. When the user stops speaking, no audio reaches the API. Both `server_vad` and `semantic_vad` need continuous audio to detect turn boundaries. An interval sends zero-filled 10ms silence frames every 20ms when no real audio has arrived for 80ms, giving the VAD the clean silence boundary it needs. Silence padding is always active regardless of VAD type.

### Architectural Decision: Why Realtime API

The original spec called for a three-service chain (Deepgram STT → Claude/GPT LLM → ElevenLabs TTS). During Phase 2 implementation, this architecture hit latency issues:

- Deepgram's endpointing struggled with open-mic Discord audio (background noise prevented reliable silence detection).
- Sequential sentence synthesis added pauses between sentences.
- Total end-to-end latency exceeded 5 seconds in many cases.

The OpenAI Realtime API replaces all three services with a single WebSocket connection. Key advantages:

- **Speech-to-speech** removes the STT → text → TTS round-trip. The model processes audio directly.
- **Streaming response audio** begins playing before the full response is generated.
- **Single connection** reduces network hops and connection overhead.

### Architectural Decision: Why Persistent Streaming + server_vad

The architecture went through several iterations:

1. **Batch audio (Phase 2 initial):** Discord silence detection → buffer → batch send → `turn_detection: null`. Worked reliably for single-turn Q&A but didn't support follow-ups, barge-in, or natural conversation flow.

2. **Streaming + semantic_vad (first attempt):** Failed because `semantic_vad` with `interrupt_response: true` was buggy at the time — interruptions didn't reliably cancel responses.

3. **Persistent streaming + server_vad (current):** Audio streams continuously to the API. `server_vad` with `create_response: true` and `interrupt_response: true` handles turn detection, response generation, and interruption automatically. Combined with `conversation.item.truncate` for accurate interruption history. Works reliably with Discord's audio pipeline.

4. **Persistent streaming + semantic_vad (attempted, reverted):** `semantic_vad` with `eagerness` was tested but exhibited ~10 second latency for turn detection through Discord's audio pipeline (Opus encoding/decoding + WebSocket transport add enough jitter that the semantic classifier can't cleanly detect turn boundaries). Reverted to `server_vad` as default; `semantic_vad` remains available via `VAD_TYPE` env var for future testing.

The key challenge with Discord audio is that it only sends Opus packets during voice activity. Without silence padding, the VAD never receives the silence it needs to fire `speech_stopped`. The fix: send zero-filled PCM frames to the API when no real audio has arrived for 80ms. This applies to both `server_vad` and `semantic_vad`.

---

## 2. State Machine

The pipeline is a per-guild state machine with four states. Only one user can have an active session at a time; additional wake word detections are queued (see section 5).

```
       ┌──────┐  wake word   ┌────────────┐
       │ Idle │─────────────►│ Connecting │
       └──────┘              └────────────┘
          ▲                       │
          │                  WS connected
          │                       │
          │                       ▼
          │  idle timeout   ┌──────────┐  first response audio  ┌──────────┐
          │◄────────────────│  Active  │◄──────────────────────│ Speaking │
          │  (3s no audio)  └──────────┘   response done /      └──────────┘
          │                       ▲        user barge-in             │
          │                       │                                  │
          │                       └──────────────────────────────────┘
          │
          └── error / user left / end_conversation tool
```

### State Definitions

| State | Entry Trigger | Active Work | Exit Trigger | Duration |
|-------|---------------|-------------|--------------|----------|
| **Idle** | Idle timeout / error / end_conversation / queue empty | Porcupine processing all subscribed user streams | Wake word detected | Indefinite |
| **Connecting** | Porcupine detection event | Playing confirmation tone; opening Realtime API WebSocket; buffering 24 kHz audio | WebSocket connected | 0.5–2 s |
| **Active** | WS connected / response complete / barge-in | Audio streaming continuously to API; server_vad listening for speech boundaries; idle timer running (3s) | First response audio chunk / idle timeout | 0.1–3 s |
| **Speaking** | First `response.audio.delta` received | Response audio streaming to Discord AudioPlayer via PassThrough; local barge-in detection (energy threshold) | `response.done` / user barge-in / server VAD interruption | 1–60 s |

### Transition Rules

- **Idle → Connecting:** Porcupine returns keyword index >= 0. Record the triggering `userId`. Pause that user's wake word detector. Begin buffering 24 kHz audio while WebSocket connects.
- **Connecting → Active:** WebSocket connected, session configured. Flush any buffered audio to the API. Start silence padding and idle timer.
- **Active → Speaking:** First `response.audio.delta` arrives. Create a `PassThrough` stream and start playback. Clear the idle timer.
- **Speaking → Active (response complete):** `response.done` received. End the response stream gracefully. Reset idle timer.
- **Speaking → Active (barge-in):** User speaks over the bot (detected locally by RMS energy threshold ≥ 600 on a single audio chunk). Stop playback immediately. The server VAD will also detect the interruption and auto-cancel the response. Reset idle timer.
- **Active → Idle (idle timeout):** No user audio for 3 seconds (configurable via `IDLE_TIMEOUT_MS`). Close the WebSocket and process the queue.
- **Any → Idle (error/abort):** WebSocket error, user left the channel, or model called `end_conversation` tool. Stop playback, close session, return to idle.

### Constraints

- The active user's Porcupine detector is **paused** for the duration of the session to prevent re-triggering on the bot's own voice or the wake word within the question.
- During an active session, only the triggering user's 24 kHz audio streams to the API. Other users' streams continue through Porcupine (detections queued).
- The Realtime API WebSocket is **persistent per session** — it stays open across multiple turns (question → answer → follow-up → answer) and closes on idle timeout or dismissal.
- **Silence padding** runs continuously during `active` and `speaking` states. Every 20ms, if no real audio has arrived for 80ms, a 10ms silence frame is sent to the API. Always active regardless of VAD type.
- If the bot is disconnected from the voice channel during any active state, abort immediately, close the WebSocket, and clean up all resources.

---

## 3. Component Specifications

Each section maps to a source file. Inputs, outputs, and contracts are exact.

### 3.1 `src/index.ts` — Entry Point

**Responsibility:** Bootstrap the application.

1. Load environment via `dotenv`.
2. Call `getConfig()` to validate required env vars — crash early if missing.
3. Call `createBot()` to build the Discord client.
4. Call `bot.login(config.discord.token)`.
5. On unhandled rejection / uncaught exception: log and exit with code 1.

No pipeline logic lives here.

### 3.2 `src/bot/client.ts` — Discord Client

**Responsibility:** Create the Discord.js client, register event handlers and slash commands.

**Intents required:**
- `Guilds` — guild metadata
- `GuildVoiceStates` — voice channel join/leave/move events
- `GuildMessages` — fallback text interaction (optional)
- `MessageContent` — read message content (optional)

**On `ready`:**
1. Log bot tag.
2. Call `registerCommands(config.discord.clientId, config.discord.token)`.

**On `interactionCreate`:**
1. Route `/join` → `handleJoin(interaction)`
2. Route `/leave` → `handleLeave(interaction)`
3. Route `/status` → `handleStatus(interaction)` (Phase 4)

**Exports:** `createBot(): Promise<Client>`

### 3.3 `src/bot/commands.ts` — Slash Commands

**Commands:**

| Command | Description | Behavior |
|---------|-------------|----------|
| `/join` | Join your current voice channel | If user is in a voice channel, join it. If bot is already in a channel in this guild, reply with error. If user is not in a voice channel, reply with ephemeral "Join a voice channel first." |
| `/leave` | Leave the voice channel | If bot is in a channel, disconnect and clean up pipeline state. If not, reply with ephemeral "I'm not in a voice channel." |
| `/status` | Show bot status (Phase 4) | Reply with current state, queue depth, uptime, latency stats. |

**Registration:** Global application commands via `REST.put(Routes.applicationCommands(...))`. Called once on bot ready.

### 3.4 `src/bot/voice.ts` — Voice Connection & Dual Resampler Pipeline

**Responsibility:** Join/leave voice channels, manage per-user audio receive pipelines with dual resamplers.

**Class: `VoiceManager`**

Manages the voice connection, per-user audio pipelines, and the `Orchestrator` instance.

**Per-user pipeline:**

Each subscribed user gets:
1. A `ResilientOpusDecoder` (wraps `prism.opus.Decoder`, silently drops malformed packets instead of crashing the stream).
2. Two FFmpeg resampler processes:
   - **16 kHz mono** — feeds Porcupine wake word detection.
   - **24 kHz mono** — feeds the Realtime API (via `Orchestrator.forwardAudio()`).
3. A `WakeWordDetector` instance.

The decoded 48 kHz stereo PCM is tee'd to both resamplers via `opusDecoder.on('data')`.

**Audio format at each stage:**

| Stage | Format | Sample Rate | Channels | Encoding | Consumer |
|-------|--------|-------------|----------|----------|----------|
| Discord → receiver | Opus packets | 48 kHz | stereo | Opus | — |
| After ResilientOpusDecoder | PCM | 48 kHz | stereo | s16le | — |
| After FFmpeg resampler 16k | PCM | 16 kHz | mono | s16le | Porcupine |
| After FFmpeg resampler 24k | PCM | 24 kHz | mono | s16le | Realtime API |

**Speaker tracking:**
- On `receiver.speaking` `start` event: if user is not already subscribed, call `subscribeToUser()` to create the full pipeline.
- No `end` event listener needed — the server VAD handles turn detection. Audio streams continuously to the API via `orchestrator.forwardAudio()`.
- Only clean up pipelines when user leaves the voice channel.

**FFmpeg process management:**
- Two FFmpeg processes per subscribed user. Kept alive as long as the user is in the channel.
- On unexpected exit: log and respawn automatically.

### 3.5 `src/pipeline/wake.ts` — Wake Word Detection

**Responsibility:** Run Porcupine on 16 kHz mono PCM streams and emit detection events.

**Class: `WakeWordDetector`**

```typescript
class WakeWordDetector extends EventEmitter {
  constructor(accessKey: string, keywordPath: string)
  processAudio(pcmBuffer: Buffer): void
  pause(): void
  resume(): void
  destroy(): void
}
```

**Events emitted:**
- `detection` → `{ userId: string, timestamp: number }`

**Audio contract:**
- Input: 16 kHz, mono, s16le PCM.
- Frame size: **512 samples** (1024 bytes) per call to `porcupine.process()`.
- Each frame = 32 ms of audio.
- Buffer incoming PCM and split into exact 512-sample frames. Leftover bytes carry to next call.

**Porcupine initialization:**
```typescript
const porcupine = new Porcupine(
  accessKey,
  [keywordPath],   // path to hey-relay.ppn (or BuiltinKeyword.PORCUPINE for testing)
  [0.5]            // sensitivity (0.0–1.0, start at 0.5, tune empirically)
);
```

**Custom wake word:** The target wake word is "Hey Relay". Train it via the [Picovoice Console](https://console.picovoice.ai/) and place the `.ppn` file in the project root as `hey-relay.ppn`. If this file is not found at boot, the bot falls back to the built-in keyword "porcupine" for testing.

**`pause()` / `resume()`:** Controlled by the state machine. When paused, `processAudio` is a no-op (audio frames are discarded). This prevents self-triggering during Speaking state.

**Error handling:** If Porcupine throws `ActivationError`, log and crash (bad access key). If `InvalidArgumentError`, log a warning with details about platform mismatch for the `.ppn` file.

### 3.6 `src/pipeline/realtime.ts` — OpenAI Realtime API Client

**Responsibility:** Maintain a persistent WebSocket to the OpenAI Realtime API. Audio streams continuously — the API's `server_vad` handles turn detection, response generation, and interruption. Supports function calling for knowledge retrieval and conversation dismissal.

**Class: `RealtimeSession`**

```typescript
class RealtimeSession extends EventEmitter {
  constructor(config: RealtimeConfig)
  connect(): Promise<void>
  sendAudio(pcm16_24k: Buffer): void
  sendToolResult(callId: string, result: string): void
  cancelResponse(): void
  close(): void
  get isConnected(): boolean
}
```

**Events emitted:**
- `speaking` — first audio chunk of response received
- `audio` → `Buffer` — 24 kHz mono PCM16 response audio chunk
- `done` — response complete (only for completed responses, not cancelled/failed)
- `interrupted` — server VAD detected user speech during a response
- `transcript` → `string` — input transcription (for logging)
- `function_call` → `FunctionCallEvent` — model wants to call a tool
- `error` → `Error`

**Session configuration (flat format):**
```typescript
{
  type: 'session.update',
  session: {
    instructions: getSystemPrompt(),
    modalities: ['audio', 'text'],
    voice: 'ash',
    input_audio_format: 'pcm16',
    output_audio_format: 'pcm16',
    input_audio_transcription: { model: 'gpt-4o-mini-transcribe' },
    turn_detection: {
      type: 'server_vad',              // configurable via VAD_TYPE env var
      create_response: true,
      interrupt_response: true,
      silence_duration_ms: 400,
      threshold: 0.5,
    },
    tools: [...],         // search_game_knowledge, search_live_info, end_conversation
    tool_choice: 'auto',
  },
}
```

**Audio input (continuous streaming):** The orchestrator calls `sendAudio()` on every 24 kHz PCM chunk — audio flows to the API at all times during an active session. The API's `server_vad` detects when the user starts and stops speaking.

**Audio output:** `response.audio.delta` events contain base64-encoded 24 kHz mono PCM16 chunks. The first chunk triggers the `speaking` event. All chunks are emitted as `audio` events.

**Turn detection:** Handled by `server_vad` on the API side (configurable via `VAD_TYPE` env var, can switch to `semantic_vad`):
- `create_response: true` — automatically generates a response when the user finishes speaking
- `interrupt_response: true` — automatically cancels the current response when the user starts speaking again
- `silence_duration_ms: 400` — how long to wait after speech stops (default 200ms was too aggressive)
- `threshold: 0.5` — filters noise and residual FFmpeg buffer flushes

When `VAD_TYPE=semantic_vad` is set, the config switches to `semantic_vad` with configurable `eagerness` (`low`/`medium`/`high`/`auto`). Note: `semantic_vad` currently exhibits high latency (~10s) through Discord's audio pipeline and is not recommended as default.

**Interruption handling:** When `input_audio_buffer.speech_started` fires during an active response (`isSpeaking === true`), the session emits `'interrupted'`. The client sends `conversation.item.truncate` with the number of audio milliseconds actually played, so the model's conversation history reflects what the user actually heard (not the full unplayed response). The `response.done` handler checks `event.response.status` — cancelled and failed responses are logged but do not emit `'done'`.

**Function calling:** When the model calls a tool, the `response.function_call_arguments.done` event fires. The session emits `function_call` with `callId`, `name`, and `arguments`. After the orchestrator processes the call, it sends the result via `sendToolResult()`, which creates a `function_call_output` conversation item and triggers a new `response.create`.

**Connection lifecycle:**
- Opened on wake word detection (during `connecting` state).
- Stays alive across multiple turns (follow-up questions).
- Closed on idle timeout (3s), `end_conversation` tool call, error, or user leaving.
- Max session: 55 minutes (API limit is 60).

**Response audio conversion:** `convert24kMonoTo48kStereo()` upsamples response audio for Discord playback by duplicating each sample (24k → 48k) and copying mono to both stereo channels.

### 3.7 `src/knowledge/retriever.ts` — RAG Retrieval via Function Calling (Phase 3)

**Responsibility:** Handle `search_game_knowledge` function calls from the Realtime API by querying Supabase pgvector and returning relevant game knowledge.

**Integration pattern:** Rather than pre-stuffing session instructions with context (which would require transcribing the question before the Realtime API session opens), retrieval is triggered by the model itself via function calling. A `search_game_knowledge` tool is registered on the Realtime API session. When the model hears a question that needs game facts, it calls the tool → this module queries pgvector → returns context → the model incorporates it into its spoken response. This pattern is adapted from [openai/openai-realtime-agents](https://github.com/openai/openai-realtime-agents).

**Function signature:**
```typescript
async function retrieveContext(
  query: string,
  config: { supabaseUrl: string, supabaseKey: string, openaiKey: string },
): Promise<{ chunks: Array<{ content: string, similarity: number, metadata: object }> }>
```

**Supabase table schema:**
```sql
CREATE TABLE wiki_chunks (
  id          bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  content     text NOT NULL,
  embedding   vector(1536),
  metadata    jsonb NOT NULL DEFAULT '{}',
  -- metadata fields:
  --   source:      'marathonwiki' | 'fandom' | 'reddit' | 'curated'
  --   type:        'weapon' | 'runner' | 'map' | 'mechanic' | 'quest' | 'lore' | 'faction' | 'general'
  --   stability:   'stable' | 'dynamic'
  --   title:       original page/section title
  --   url:         source URL
  --   revision_id: MediaWiki revision ID (for incremental updates)
  --   updated_at:  ISO timestamp of last scrape
  created_at  timestamptz DEFAULT now()
);

CREATE INDEX ON wiki_chunks
  USING hnsw (embedding vector_cosine_ops);
```

**Why HNSW over IVFFlat:** HNSW requires no training step, provides better recall at our scale (thousands of chunks, not millions), and is the index type recommended by Supabase's own documentation and reference implementations.

**Embedding:** OpenAI `text-embedding-3-small` (1536 dimensions).

**Retrieval:**
1. Embed the query string from the function call.
2. Query Supabase for top-5 most similar chunks using cosine similarity.
3. Return the chunk contents, similarity scores, and metadata.
4. The Realtime API model uses the returned context to formulate its spoken answer.

**RPC function (Supabase):**
```sql
CREATE OR REPLACE FUNCTION match_wiki_chunks(
  query_embedding vector(1536),
  match_count int DEFAULT 5,
  match_threshold float DEFAULT 0.5
)
RETURNS TABLE (
  id bigint,
  content text,
  metadata jsonb,
  similarity float
)
LANGUAGE sql STABLE
AS $$
  SELECT id, content, metadata,
         1 - (embedding <=> query_embedding) AS similarity
  FROM wiki_chunks
  WHERE 1 - (embedding <=> query_embedding) > match_threshold
  ORDER BY embedding <=> query_embedding
  LIMIT match_count;
$$;
```

### 3.8 `src/knowledge/scraper.ts` — Wiki Scraper (Phase 3, new file)

**Responsibility:** Scrape Marathon wikis, chunk content, embed, and upsert into Supabase.

**Reference implementations:** Scraping patterns adapted from [SillyTavern-Fandom-Scraper](https://github.com/SillyTavern/SillyTavern-Fandom-Scraper) (TypeScript, proven at scale — 44K pages in ~4 minutes from the Fallout wiki).

**Data sources (in priority order):**
1. Fandom Wiki (marathonthegame.fandom.com) — MediaWiki API
2. MarathonWiki (marathonwiki.com) — MediaWiki API
3. Curated game knowledge document (static, bundled with the project)

**Scraping flow:**
1. `GET /api.php?action=query&list=allpages&aplimit=500&format=json` — enumerate all pages (paginate with `apcontinue`).
2. For each page: use `wtf_wikipedia`'s built-in fetch — `wtf.fetch(title, { domain: 'marathonthegame.fandom.com' })` — which handles the MediaWiki API call and returns a parsed document with structured sections, infoboxes, and clean text. No separate HTTP client needed.
3. Iterate `doc.sections()` to extract section-level chunks as clean text via `section.text()`.
4. Chunk by section. Target ~500 tokens per chunk. If a section exceeds 800 tokens, split at paragraph boundaries with ~50 token overlap between chunks to prevent losing context at boundaries.
5. Tag each chunk with metadata: `source`, `type` (inferred from page category/title), `stability` (inferred: patch notes/meta = dynamic, lore/maps = stable), `title`, `url`, `revision_id`.
6. Embed all chunks via OpenAI `text-embedding-3-small`.
7. Upsert into Supabase `wiki_chunks` table (match on `source` + `title` + content hash to avoid duplicates).

**Incremental updates:** Each page's `revision_id` (from MediaWiki's `action=query&prop=revisions&rvprop=ids|timestamp`) is stored in chunk metadata. On subsequent scrapes, compare the current revision ID against the stored one — only re-scrape and re-embed pages whose revision has changed.

**Run mode:** Standalone script invokable via `npm run scrape` or imported by the bot for on-demand refresh.

### 3.9 `src/utils/config.ts` — Configuration

**Responsibility:** Validate and export all environment configuration at startup.

**Required env vars (crash if missing):**
- `DISCORD_BOT_TOKEN`
- `DISCORD_CLIENT_ID`
- `PICOVOICE_ACCESS_KEY`
- `OPENAI_API_KEY`

**Required for each phase:**

| Phase | Required Vars |
|-------|---------------|
| 1 | `DISCORD_BOT_TOKEN`, `DISCORD_CLIENT_ID`, `PICOVOICE_ACCESS_KEY` |
| 2 | Phase 1 + `OPENAI_API_KEY` |
| 3 | Phase 2 + `SUPABASE_URL`, `SUPABASE_SECRET_KEY` |
| 4 | Phase 3 (no new vars) |

**Config interface:**
```typescript
interface Config {
  discord: { token: string; clientId: string };
  picovoice: { accessKey: string };
  openai: { apiKey: string; realtimeVoice: string };
  supabase: { url: string; secretKey: string };
}
```

`OPENAI_REALTIME_VOICE` selects the Realtime API response voice. Default: `ash`. Options: `alloy`, `ash`, `ballad`, `coral`, `echo`, `sage`, `shimmer`, `verse`, `marin`, `cedar`.

### 3.10 `src/utils/logger.ts` — Logging

**Responsibility:** Timestamped structured logging with per-stage timing.

Already implemented. No changes needed for Phase 1. In Phase 4, extend to write JSON logs for latency analysis:

```typescript
function logTiming(requestId: string, stage: string, durationMs: number): void
```

---

## 4. Audio Pipeline Detail

### Receive Path (Discord → Porcupine / Realtime API)

```
User speaks in Discord
  │
  ▼
Opus packets (per-user, via receiver.subscribe)
  │
  ▼ ResilientOpusDecoder (wraps prism-media, drops bad packets)
48 kHz, stereo, s16le PCM
  │
  ├──► FFmpeg resampler (16 kHz mono)
  │       │
  │       ▼
  │    WakeWordDetector.processAudio(buffer)
  │       Split into 512-sample (1024-byte) frames
  │       porcupine.process(frame) → keyword index
  │
  │   [if keyword detected and state == Idle]
  │       Emit 'detection' event → orchestrator.handleWakeDetection()
  │       Orchestrator: idle → connecting → active
  │
  └──► FFmpeg resampler (24 kHz mono)
          │
          ▼
       Orchestrator.forwardAudio(userId, chunk)
          │
          ├── [state == connecting] → buffer locally
          ├── [state == active/speaking] → sendAudio() to API (continuous)
          └── [barge-in check] → if speaking && energy ≥ 600 → stopPlayback()
```

### Playback Path (Realtime API → Discord)

```
OpenAI Realtime API response.audio.delta events
  │
  ▼ base64 decode → 24 kHz mono PCM16 chunks
  │
  ▼ convert24kMonoTo48kStereo() — sample doubling + mono→stereo
  │
  ▼ PassThrough stream (written to continuously during response)
  │
  ▼ createAudioResource(stream, { inputType: StreamType.Raw })
  │
  ▼ AudioPlayer.play(resource)
  │
  ▼ VoiceConnection.subscribe(player)
  │
  ▼ Discord voice channel (all users hear it)
```

### FFmpeg Process Management

- Spawn **two FFmpeg processes per subscribed user** (16 kHz + 24 kHz). Keep them alive as long as the user is in the voice channel.
- Decoded 48 kHz stereo PCM is written to both resamplers via `opusDecoder.on('data')`.
- On user leaving the voice channel: kill both FFmpeg processes and clean up.
- On FFmpeg unexpected exit: log error, respawn automatically.

---

## 5. Multi-User Queue

When the bot is not in Idle state and another user says the wake word, the request is queued.

### Data Structure

```typescript
interface QueueEntry {
  userId: string;
  detectedAt: number;  // Date.now()
}

const queue: QueueEntry[] = [];  // FIFO, max length 3
```

### Rules

| Scenario | Behavior |
|----------|----------|
| Wake word detected, state is Idle | Process immediately (no queue) |
| Wake word detected, state is not Idle, queue length < 3 | Add to queue, play short "got it" tone to acknowledge |
| Wake word detected, state is not Idle, queue length >= 3 | Ignore detection, play short "busy" tone |
| Current request finishes (→ Cooldown) | Dequeue next entry, transition to Activated, start listening to that user |
| Queued user leaves the voice channel | Remove their entry from the queue |
| Queue entry older than 60 seconds when dequeued | Discard (stale), dequeue next |

### Feedback Tones

| Tone | Frequency | Duration | Meaning |
|------|-----------|----------|---------|
| Confirmation | 880 Hz | 150 ms | Wake word recognized, listening |
| Queued | 660 Hz, 880 Hz (two-tone) | 200 ms | Added to queue |
| Busy | 440 Hz | 200 ms | Queue full, try again later |
| Error | 330 Hz | 300 ms | Something went wrong |

Generate tones programmatically as PCM sine waves. No external audio files needed.

---

## 6. Discord Interface

### Slash Commands

| Command | Options | Response |
|---------|---------|----------|
| `/join` | None | Ephemeral: "Joined {channel}. Say 'Hey Relay' to ask a question." |
| `/leave` | None | Ephemeral: "Left the voice channel." |
| `/status` | None | Ephemeral: "State: {state} · Queue: {n} · Uptime: {time} · Avg latency: {ms}" |

### Required Bot Permissions

- `Connect` — join voice channels
- `Speak` — play audio
- `Use Voice Activity` — receive audio without push-to-talk

### Gateway Intents

- `Guilds`
- `GuildVoiceStates`
- `GuildMessages` (for potential text fallback)
- `MessageContent` (for potential text fallback)

### Voice State Tracking

Listen for `voiceStateUpdate` events to:
- Detect when a user leaves the channel → unsubscribe their audio stream, remove from queue.
- Detect when the bot is moved or disconnected → clean up all pipeline state.
- ~~Detect when the bot is alone in the channel for > 5 minutes → auto-leave~~ — removed; bot stays in channel indefinitely.

---

## 7. Knowledge Layer (Phase 3 — Knowledge Pipeline v2)

### Three-Tier Knowledge Architecture

| Tier | Source | Latency | Use Case |
|------|--------|---------|----------|
| **Fat system prompt** | Auto-generated from knowledge base (~4000 tokens) | Instant (in context) | Common knowledge — shells, factions, core mechanics, weapons overview |
| **Function calling (RAG)** | Supabase pgvector hybrid search | ~1-2s (tool call) | Specific details — exact weapon stats, quest walkthroughs, material farming locations, niche lore |
| **Live web search** | Tavily API | ~2-3s (tool call) | Dynamic/meta content — patch notes, tier lists, "is X still broken?", recent news |

The model answers most questions from the fat system prompt (instant). It only reaches for tools when it genuinely doesn't have precise information, creating a natural conversational feel rather than a search-engine-with-a-voice.

### RAG Pipeline (Knowledge Pipeline v2)

```
Offline (scraper — npm run scrape):
  MediaWiki API (action=parse) → page HTML
    → Cheerio parsing → structured sections + infoboxes
    → section-level chunking (~500 tokens, ~50 token overlap)
    → OpenAI text-embedding-3-small → vector (1536 dims)
    → Supabase pgvector upsert (with revision_id)

Offline (prompt generation — npm run generate-prompt):
  Query all wiki_chunks → rank by importance
    → Truncate to ~4000 tokens
    → Write to src/knowledge/system-prompt.ts

Online (per query, via function calling):
  Model hears question → answers from fat system prompt if possible
    → If unsure, calls search_game_knowledge({ query: "..." })
    → Retriever: hybrid search (pgvector cosine + FTS with RRF fusion)
    → Returns top-5 chunks as tool result
    → Model speaks grounded answer
```

### Function Tools (registered on Realtime API session)

The Realtime API supports function calling — the model can invoke server-side tools mid-conversation. Two tools are registered on each session:

```typescript
{
  name: 'search_game_knowledge',
  description: 'Search the Marathon game knowledge base for specific information about weapons, runners, shells, maps, mechanics, quests, factions, or lore.',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'What to search for in the knowledge base' }
    },
    required: ['query']
  }
}
```

```typescript
{
  name: 'search_live_info',
  description: 'Search the web for current Marathon meta, patch notes, balance changes, or community discussions. Use when the knowledge base doesn\'t have recent or meta-dependent information.',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'What to search for online' }
    },
    required: ['query']
  }
}
```

**How it works:** When the model receives a `response.function_call_arguments.done` event, the orchestrator routes the call to the appropriate handler (pgvector retrieval or web search), then sends the result back via a `conversation.item.create` event with `role: 'tool'`, and triggers a new `response.create` so the model can speak the answer with the retrieved context.

This pattern is adapted from [openai/openai-realtime-agents](https://github.com/openai/openai-realtime-agents). It eliminates the need to pre-transcribe the question or pre-fetch context before opening the session.

### Answer Mode Selection

The model naturally handles answer modes based on the tool results it receives:

| Scenario | Model Behavior |
|----------|---------------|
| `search_game_knowledge` returns high-similarity chunks | Confident, direct answer grounded in wiki content |
| `search_game_knowledge` returns low-similarity or no results | Model calls `search_live_info` as fallback, or hedges with "I'm not sure" |
| Question is about meta/balance/patches | Model calls `search_live_info` directly |
| User says "that's wrong" | Model re-queries with refined search terms |

### Live Search Implementation

`search_live_info` calls a web search API (e.g., Tavily, SerpAPI, or Brave Search) scoped to Marathon game content. Returns top-3 snippet results as text for the model to synthesize into a spoken answer.

### Curated Knowledge (Current State)

Until Phase 3 is complete, the Realtime API session instructions include a condensed version of the game knowledge covering shells, weapons, maps, factions, and core mechanics. This is baked into the `instructions` field of the `session.update` event. Once Phase 3 is live, the static knowledge in the system prompt can be reduced — the model will call `search_game_knowledge` for specific facts instead.

---

## 8. Latency Budget

### Per-Component Targets

| Component | Target | Hard Limit | Measurement Point |
|-----------|--------|------------|-------------------|
| Wake word detection | < 20 ms | 50 ms | Porcupine `process()` return |
| Audio resample (FFmpeg) | < 10 ms | 30 ms | PCM in → PCM out |
| Confirmation tone playback | < 100 ms | 200 ms | Detection event → audio playing |
| Silence detection | 1500 ms | 1500 ms | Discord speaking end → silence timer fires (configurable) |
| Realtime API connection | < 500 ms | 1000 ms | WebSocket open → `session.created` |
| Realtime API first audio | < 500 ms | 1000 ms | Audio committed → first `response.audio.delta` |
| Audio format conversion | < 1 ms | 5 ms | 24 kHz mono → 48 kHz stereo |
| Discord playback start | < 100 ms | 200 ms | Audio resource created → playing |
| **End-to-end** | **< 2.0 s** | **3.0 s** | **End of speech → first audio playing** |

### Streaming Strategy

```
Time ──────────────────────────────────────────────────────────────►

Wake word:     [Hey Relay]
                    │
WS connect:        [── connect ──]
                                  │ connected, audio flushed
User speaks:       [─ buffered ─][──── streaming continuously ────]
                                                                   │ user stops
Silence pad:                                                       [silence frames]
                                                                          │ 400ms
Server VAD:                                                          speech_stopped
                                                                     → auto-commit
                                                                     → auto-respond
                                                                          │
Realtime API:                                                             [─── generates ──]
                                                                              ▼ first audio
Playback:                                                                 [▶▶▶▶▶▶▶▶▶▶▶▶▶▶▶]

Follow-up:    (user speaks again)                                              ▼ barge-in or
              [──── new question ────]                                    wait for done
                                      │ 400ms silence                          │
                                      → new response                           ▼
                                                                          [▶▶▶▶▶▶▶▶]
```

The key insight: audio streams continuously to the API — the server VAD handles all turn detection. The WebSocket opens on wake word and stays alive for follow-ups. Silence padding ensures the VAD sees clean silence when Discord stops sending packets. Barge-in is detected locally (energy threshold) to stop the AudioPlayer immediately, while the server VAD handles API-side cancellation.

### Optimization Checklist

- [x] Single WebSocket connection for STT + LLM + TTS (Realtime API)
- [x] Continuous audio streaming with server_vad turn detection
- [x] Pre-connect WebSocket on wake word detection (audio buffered during connection)
- [x] Stream response audio via PassThrough — play before full response
- [x] Keep FFmpeg resampler processes alive per user
- [x] Silence padding for reliable speech boundary detection
- [x] Local energy-based barge-in for instant playback stop
- [x] Persistent session for multi-turn follow-ups (no reconnect per question)
- [ ] Host on a server co-located with Discord voice servers and API endpoints (US East)

---

## 9. Phase Deliverables

### Phase 1 — Audio Pipeline (complete)

**Goal:** Bot joins a voice channel, hears users, detects the wake word, and plays a confirmation tone.

**Files implemented:**
- `src/bot/client.ts` — slash command handling and voice state events
- `src/bot/commands.ts` — `/join` and `/leave` registration
- `src/bot/voice.ts` — per-user audio pipelines with speaker tracking
- `src/pipeline/wake.ts` — Porcupine integration
- `src/pipeline/audio.ts` — FFmpeg resamplers and tone generator

**Acceptance criteria:**
- [x] `npm run dev` → bot comes online, logs tag
- [x] `/join` → bot joins the user's voice channel
- [x] `/leave` → bot disconnects cleanly
- [x] `/join` when user not in voice → ephemeral error reply
- [x] Audio receive pipeline produces 16 kHz mono PCM
- [x] Wake word triggers a detection log with userId
- [x] Confirmation tone plays in Discord on wake word detection
- [x] Bot continues listening after playing the tone
- [x] Bot runs stable for 10+ minutes without crashes

### Phase 2 — Voice Loop via OpenAI Realtime API (complete)

**Goal:** Full voice conversation. Ask a question, get a spoken answer. Uses the OpenAI Realtime API for speech-to-speech in a single WebSocket hop.

**Architecture evolution:** Went through batch audio (Phase 2) → persistent streaming + server_vad (conversational rearchitecture). See `PHASE-2-SUMMARY.md` and `CONVERSATIONAL-SUMMARY.md` for details.

**Files implemented:**
- `src/pipeline/realtime.ts` — Realtime API WebSocket client with persistent streaming, server_vad, function calling, interruption handling
- `src/pipeline/orchestrator.ts` — 4-state machine (idle/connecting/active/speaking) with silence padding, energy-based barge-in, idle timer
- `src/bot/voice.ts` — dual resampler pipeline (16 kHz for Porcupine + 24 kHz for continuous streaming)
- `src/pipeline/audio.ts` — FFmpeg resamplers and tone generator

**Acceptance criteria:**
- [x] Wake word → question → spoken answer works end-to-end
- [x] Bot answers Marathon game questions correctly
- [x] Bot does not re-trigger on its own voice (Porcupine paused during session)
- [x] Streaming works: audio plays before full response is generated
- [x] End-to-end latency ~1-3s (end of speech → first audio playing)
- [x] Multi-user queue: second user gets queued, served after first completes
- [x] Idle timeout: if no user audio for 3s after playback drains, bot closes session and returns to Idle
- [x] Error in any pipeline stage → bot returns to Idle gracefully
- [x] Follow-up questions work within the same session (no re-wake needed)
- [x] Barge-in: user can interrupt the bot mid-response
- [x] Dismissal: "shut up" / "stop talking" → bot goes silent until next wake word

### Phase 3 — Knowledge Layer (complete)

**Goal:** Bot answers from a three-tier knowledge architecture — fat system prompt for common knowledge, RAG for specific details, live web search for dynamic content.

**Files implemented:**
- `src/knowledge/scraper.ts` — Cheerio-based wiki scraper with structured section extraction, infobox parsing, incremental updates
- `src/knowledge/retriever.ts` — Hybrid search (pgvector cosine + FTS with RRF fusion), query-type detection for pre-filtering
- `src/knowledge/live-search.ts` — Tavily API integration for dynamic/meta questions
- `src/knowledge/system-prompt-loader.ts` — Loads auto-generated fat system prompt or falls back to hardcoded prompt
- `src/knowledge/system-prompt.ts` — Auto-generated prompt (output of `npm run generate-prompt`)
- `scripts/scrape.ts` — CLI entry point for `npm run scrape`
- `scripts/generate-prompt.ts` — Generates fat system prompt from knowledge base chunks

**Acceptance criteria:**
- [x] `npm run scrape` populates Supabase with wiki chunks and embeddings (HNSW index)
- [x] Asking a Marathon question triggers `search_game_knowledge` function call (verified by logging)
- [x] Retriever returns relevant chunks and model speaks grounded answers
- [x] Answers are grounded in wiki content (not hallucinated)
- [x] Stable questions (map layouts, quest objectives) are answered confidently
- [x] Dynamic questions (meta, best weapons) trigger `search_live_info`
- [x] Incremental scrape via `revision_id` comparison only re-processes changed pages
- [x] Supabase table has correct schema with metadata, HNSW vector index, and FTS column
- [x] Fat system prompt auto-generated and truncated to ~4000 tokens
- [x] Model prioritises system prompt knowledge over tool calls for common questions
- [x] Model calls `search_game_knowledge` immediately when it can't give a precise answer (no hedging)

### Phase 4 — Polish & Deploy

**Goal:** Production-ready, deployable, observable.

**Files to implement / update:**
- `src/bot/commands.ts` — add `/status` command
- `src/utils/logger.ts` — structured JSON logging, latency tracking
- Error handling hardening across all modules
- Deployment config (Dockerfile, Railway/Fly config)

**New files:**
- `Dockerfile`
- `docker-compose.yml` (optional, for local dev with Supabase)
- `fly.toml` or `railway.json` (depending on hosting choice)

**Acceptance criteria:**
- [x] `/status` returns current state, queue depth, uptime, average latency
- [x] Bot recovers from Discord voice disconnection (rejoin or clean exit)
- [x] Bot recovers from Realtime API transient errors (retry once, then abort gracefully)
- [x] Latency metrics are logged per-request in structured format
- [x] ~~Auto-leave if bot is alone in channel for > 5 minutes~~ — removed; bot stays in channel indefinitely (no cost when idle, just Porcupine)
- [x] Bot deploys to a persistent host and stays online across restarts (Dockerfile ready)
- [ ] Average end-to-end latency < 1.0 s over 20 test queries
- [ ] No memory leaks over a 2-hour session (monitor heap usage)

### Phase 5 — Deploy, Track & Refresh (complete)

**Goal:** Deploy to Railway, add usage tracking and on-demand knowledge refresh.

**Files implemented / updated:**
- `railway.json` — Railway deployment config (Dockerfile builder, restart always)
- `src/utils/usage.ts` — Per-query usage tracking (user, tools, tokens, latency, rate limits)
- `src/bot/commands.ts` — Added `/scrape` command
- `src/bot/client.ts` — `/scrape` handler, usage stats in `/status`
- `src/pipeline/orchestrator.ts` — Turn-level tracking (tool calls, rate limits, interruptions, e2e timing)

**Acceptance criteria:**
- [x] Railway deployment config ready
- [x] Per-query usage logged: user, transcript, tool calls, tokens, e2e latency, rate limit flag
- [x] `/status` shows usage summary (total queries, tokens, tool breakdown, unique users)
- [x] `/scrape` triggers incremental knowledge refresh from Discord
- [ ] Deploy to Railway (requires user action: link repo + set env vars)
- [ ] Upgrade OpenAI API tier to Tier 2 (requires user action: $50 spend)

---

## 10. Open Decisions

| Decision | Options | Default | Decide By |
|----------|---------|---------|-----------|
| Hosting | Railway / Fly.io / VPS | TBD | Phase 4 — needs persistent process, WebSocket support, US East |
| Wiki refresh frequency | Daily / weekly / on-demand | Daily | Phase 4 — depends on wiki edit frequency post-launch |

### Resolved Decisions

| Decision | Resolution | Rationale |
|----------|-----------|-----------|
| STT / LLM / TTS architecture | OpenAI Realtime API (single service) | Eliminated latency from chained STT→LLM→TTS pipeline. |
| LLM provider | OpenAI (via Realtime API) | Realtime API requires OpenAI. |
| TTS provider | OpenAI (via Realtime API) | Built into Realtime API. ElevenLabs had free-tier voice restrictions. |
| STT provider | OpenAI (via Realtime API) | Built into Realtime API. Deepgram had endpointing issues with Discord open-mic audio. |
| Turn detection | `server_vad` with `create_response: true`, `interrupt_response: true`, 400ms silence, 0.5 threshold (configurable via `VAD_TYPE` + `VAD_EAGERNESS` env vars) | Batch approach couldn't support follow-ups or barge-in. `server_vad` with tuned silence duration works reliably through Discord. `semantic_vad` tested but had ~10s latency through Discord — available via env var. |
| Audio delivery | Continuous streaming; silence padding always active | Batch approach worked for single turns but couldn't support multi-turn conversation. Continuous streaming enables follow-ups, barge-in, and natural conversation flow. Silence padding (10ms frames every 20ms after 80ms gap) solves Discord's voice-activity-only packet delivery for both VAD modes. |
| Barge-in mechanism | Local energy detection (RMS ≥ 600, single chunk) stops AudioPlayer + `conversation.item.truncate`; server VAD handles API-side cancellation | Client-side `speaking:start` was too indiscriminate (triggered on coughs/echo). Explicit `response.cancel` on barge-in caused false positive cancellations. Energy threshold + server VAD is the sweet spot. `conversation.item.truncate` tells the API how much audio was actually played so conversation history stays accurate. |
| Realtime API voice | `ash` | Tested during Phase 2. `nova` was not a valid Realtime API voice. |
| Custom wake word | `Hey-Relay_en_windows_v4_0_0.ppn` (trained via Picovoice Console) | Custom `.ppn` file in project root, auto-detected at boot. Falls back to built-in `porcupine` keyword if not found. |
| Knowledge architecture | Three-tier: fat system prompt + RAG (pgvector hybrid search) + Tavily live search | Model answers most questions instantly from prompt. Only calls tools for specific/dynamic info. Creates natural conversational feel. |
| Silence timeout | `server_vad` with 400ms `silence_duration_ms` | Default 200ms was too aggressive, 400ms gives natural breathing room. `semantic_vad` with configurable `eagerness` available via env var but not recommended as default due to Discord latency. |

---

## 11. Configuration Reference

| Variable | Required | Phase | Type | Default | Description |
|----------|----------|-------|------|---------|-------------|
| `DISCORD_BOT_TOKEN` | Yes | 1 | string | — | Discord bot token |
| `DISCORD_CLIENT_ID` | Yes | 1 | string | — | Discord application ID |
| `PICOVOICE_ACCESS_KEY` | Yes | 1 | string | — | Picovoice API key for Porcupine |
| `OPENAI_API_KEY` | Yes | 2 | string | — | OpenAI API key (Realtime API + embeddings) |
| `OPENAI_REALTIME_VOICE` | No | 2 | string | `ash` | Voice for Realtime API responses |
| `SUPABASE_URL` | Opt | 3 | string | — | Supabase project URL (knowledge layer) |
| `SUPABASE_SECRET_KEY` | Opt | 3 | string | — | Supabase secret key |
| `TAVILY_API_KEY` | Opt | 3 | string | — | Tavily API key for live web search |
| `IDLE_TIMEOUT_MS` | No | 2 | number | `3000` | How long to keep the session alive after playback drains before closing |
| `VAD_TYPE` | No | 2 | string | `server_vad` | Turn detection mode: `server_vad` (recommended) or `semantic_vad` (experimental) |
| `VAD_EAGERNESS` | No | 2 | string | `medium` | Semantic VAD eagerness: `low` (8s max wait), `medium` (4s max), `high` (2s max), `auto` |
| `LOG_LEVEL` | No | 4 | string | `info` | Log verbosity: `debug`, `info`, `warn`, `error` |

---

*Spec compiled: 2026-03-18 | Last updated: 2026-03-19 (Phase 5: Railway config, usage tracking, /scrape command) | Status: Active — deployed*
