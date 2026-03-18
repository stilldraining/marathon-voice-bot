# Marathon Voice Bot — Technical Specification

**Created:** 2026-03-18
**Updated:** 2026-03-18 — Phase 2 complete (OpenAI Realtime API, batch audio, Discord silence detection)
**Status:** Active
**Brief:** `BRIEF.md` | **Research:** `RESEARCH.md` | **Setup:** `GET-STARTED.md`

---

## 1. System Overview

A Node.js + TypeScript Discord bot that joins a voice channel, listens for the wake word "Hey Relay," and uses the OpenAI Realtime API for speech-to-speech conversation about the game Marathon (Bungie, 2026). The architecture uses a per-user dual-resampler audio pipeline feeding both a local wake word detector and a local audio buffer. When the user finishes speaking (detected by Discord's built-in silence detection), the buffered audio is sent as a batch to the Realtime API, which handles STT, LLM reasoning, and TTS in a single WebSocket hop.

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
  │                            Transition → Activated
  │                            Confirmation tone plays
  │                                  │
  └──► FFmpeg 24 kHz mono ──► [if Activated, same user]
                                     │
                                     ▼
                              Buffer 24 kHz audio locally
                                     │
                              [Discord speaking 'end' + 1500ms silence]
                                     │
                                     ▼
                              Connect to OpenAI Realtime API (gpt-realtime)
                              Send buffered audio as batch:
                                input_audio_buffer.append → commit → response.create
                                     │
                                     ▼ [24 kHz mono PCM16 response audio]
                              convert24kMonoTo48kStereo()
                                     │
                                     ▼
                              createAudioResource(stream, StreamType.Raw)
                                     │
                                     ▼
                              @discordjs/voice AudioPlayer → Discord
```

### Architectural Decision: Why Realtime API

The original spec called for a three-service chain (Deepgram STT → Claude/GPT LLM → ElevenLabs TTS). During Phase 2 implementation, this architecture hit latency issues:

- Deepgram's endpointing struggled with open-mic Discord audio (background noise prevented reliable silence detection).
- Sequential sentence synthesis added pauses between sentences.
- Total end-to-end latency exceeded 5 seconds in many cases.

The OpenAI Realtime API replaces all three services with a single WebSocket connection. Key advantages:

- **Speech-to-speech** removes the STT → text → TTS round-trip. The model processes audio directly.
- **Streaming response audio** begins playing before the full response is generated.
- **Single connection** reduces network hops and connection overhead.

### Architectural Decision: Why Batch Audio (Not Streaming + VAD)

The initial Realtime API integration attempted continuous audio streaming with `semantic_vad` for automatic turn detection. This approach failed because:

- The Realtime API WebSocket takes ~1.2 seconds to connect after wake word detection. By the time the connection is established, the user has already spoken most or all of their question.
- `semantic_vad` would detect speech start on residual audio but never receive the coherent utterance, leading to 30-second timeouts with no response.
- Audio buffering with streaming was fragile — the API's VAD couldn't reliably detect turn boundaries on buffered + live audio.

The solution was adapted from the [Emmanuek5/openai-realtime-discordbot](https://github.com/Emmanuek5/openai-realtime-discordbot) reference implementation:

- **Discord handles silence detection** — the `receiver.speaking` `end` event + a 1500ms silence timer reliably detects when a user stops speaking.
- **Batch audio send** — all buffered audio is sent at once via `input_audio_buffer.append`, then `input_audio_buffer.commit` + `response.create` triggers the response.
- **`turn_detection: null`** — the API's VAD is disabled entirely. Turn-taking is handled client-side.
- This approach works reliably because the full, coherent utterance is always delivered to the API in one batch.

---

## 2. State Machine

The pipeline is a per-guild state machine with four states. Only one request processes at a time per guild; additional wake word detections are queued (see section 5).

```
          ┌──────────────────────────────────────┐
          │                                      │
          ▼                                      │
       ┌──────┐  wake word   ┌───────────┐      │
       │ Idle │─────────────►│ Activated  │      │
       └──────┘              └───────────┘      │
          ▲                       │              │
          │              first response audio    │
          │                       │              │
          │                       ▼              │
          │               ┌──────────┐           │
          │               │ Speaking │           │
          │               └──────────┘           │
          │                       │              │
          │                  playback done        │
          │                       │              │
          │                       ▼              │
          │               ┌──────────┐           │
          └───────────────│ Cooldown │───────────┘
                          └──────────┘
                         (or dequeue next)
```

### State Definitions

| State | Entry Trigger | Active Work | Exit Trigger | Duration |
|-------|---------------|-------------|--------------|----------|
| **Idle** | Bot joined channel / cooldown expires / queue empty | Porcupine processing all subscribed user streams | Wake word detected | Indefinite |
| **Activated** | Porcupine detection event | Playing confirmation tone; buffering 24 kHz user audio locally; waiting for user to stop speaking | Discord silence detection (1500ms timeout) triggers batch send to Realtime API | 0.3–30 s |
| **Speaking** | First response audio chunk received | Realtime API audio streaming to Discord AudioPlayer; Porcupine paused on all streams | `response.done` event + AudioPlayer enters Idle | 1–30 s |
| **Cooldown** | Playback complete | Check queue; re-enable Porcupine | 500 ms timer expires | 500 ms |

### Transition Rules

- **Idle → Activated:** Porcupine returns keyword index >= 0 for any subscribed user. Record the triggering `userId` and timestamp. Begin buffering 24 kHz audio.
- **Activated → Speaking:** User stops speaking (1500ms silence) → Orchestrator connects to Realtime API → sends buffered audio as batch (`append` → `commit` → `response.create`) → first `response.audio.delta` arrives → start playback via a `PassThrough` stream.
- **Activated → Idle (timeout):** 30-second session timeout. If no response is generated, close the WebSocket and return to Idle.
- **Activated → Idle (error):** If WebSocket connection fails or API returns an error, play error tone and return to Idle.
- **Activated → Idle (no audio):** If silence timeout fires but no audio was buffered (user said wake word but nothing else), return to Idle.
- **Speaking → Cooldown:** `response.done` received, response stream ended, `AudioPlayer` enters Idle.
- **Cooldown → Activated:** Queue has pending requests — dequeue and transition directly.
- **Cooldown → Idle:** Queue is empty and 500 ms elapsed.

### Constraints

- Porcupine listeners **pause** during Speaking to prevent self-triggering on the bot's own voice.
- During Activated, only the triggering user's 24 kHz audio is buffered. Other users' streams continue through Porcupine (detections queued).
- The Realtime API WebSocket is opened per-request (after the user stops speaking) and closed after the response completes. No persistent connection during Idle.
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
- On `receiver.speaking` `start` event: if user is not already subscribed, call `subscribeToUser()` to create the full pipeline. Also cancels any pending silence timer for that user (they're still talking).
- On `receiver.speaking` `end` event: do NOT unsubscribe — keep Porcupine listening. If the orchestrator is in `activated` state, start a 1500ms silence timer. When the timer fires (no new `start` event), call `orchestrator.handleSpeechEnd(userId)` to trigger the batch send to the Realtime API. Only clean up pipelines when user leaves the voice channel.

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

**Responsibility:** Open a WebSocket to the OpenAI Realtime API, send a batch of user audio, receive spoken response audio out. Handles STT, LLM reasoning, and TTS in a single connection. Turn detection is handled client-side (disabled in the API).

**Class: `RealtimeSession`**

```typescript
class RealtimeSession extends EventEmitter {
  constructor(config: RealtimeConfig)
  connect(): Promise<void>
  sendAudio(pcm16_24k: Buffer): void
  commitAndRespond(): void
  close(): void
  get isConnected(): boolean
}
```

**Events emitted:**
- `speaking` — first audio chunk of response received
- `audio` → `Buffer` — 24 kHz mono PCM16 response audio chunk
- `done` — response complete
- `transcript` → `string` — input transcription (for logging)
- `error` → `Error`

**WebSocket endpoint:**
```
wss://api.openai.com/v1/realtime?model=gpt-realtime
```

**Session configuration (sent as `session.update` after connection):**
```typescript
{
  type: 'session.update',
  session: {
    instructions: SYSTEM_PROMPT,
    modalities: ['audio', 'text'],
    voice: 'ash',  // configurable via OPENAI_REALTIME_VOICE
    input_audio_format: 'pcm16',
    output_audio_format: 'pcm16',
    input_audio_transcription: {
      model: 'gpt-4o-mini-transcribe',
    },
    turn_detection: null,  // disabled — turn detection is handled client-side
  },
}
```

**System prompt:**
```
You are Relay, a voice assistant for the game Marathon (Bungie, 2026).
You answer questions about weapons, runners, maps, mechanics, quests, and lore.

Core Marathon knowledge:
- Marathon is an extraction shooter by Bungie, released March 5, 2026.
- "Shells" are the playable character bodies/types that runners inhabit — NOT ammunition.
- Players are called "runners" and each runner picks a shell with unique abilities.
- The game is set on Tau Ceti IV, a colony that went silent 300 years ago.
- Gameplay revolves around extraction runs — drop in, loot, complete objectives, and extract.
- Loadouts are customizable with weapons, gear, and shell abilities.
- If you don't know specific details, say you're not sure rather than guessing.

Rules:
- Keep answers concise — 1-3 sentences for simple questions, up to 5 for complex ones.
- Speak naturally, as if talking to a teammate in a voice channel.
- If you don't know something, say so honestly.
```

**Audio input (batch):** The orchestrator buffers 24 kHz audio locally while the user speaks. When speech ends, it calls:
1. `sendAudio(combinedBuffer)` — base64-encodes the full utterance and sends it as an `input_audio_buffer.append` event.
2. `commitAndRespond()` — sends `input_audio_buffer.commit` followed by `response.create` to trigger the API response.

This batch approach mirrors the [reference implementation](https://github.com/Emmanuek5/openai-realtime-discordbot) and ensures the API receives the complete, coherent utterance.

**Audio output:** `response.audio.delta` events contain base64-encoded 24 kHz mono PCM16 chunks. These are decoded and emitted as `audio` events.

**Turn detection:** Disabled in the API (`turn_detection: null`). Turn-taking is handled entirely client-side using Discord's `receiver.speaking` events with a 1500ms silence timer.

**Response audio conversion:** The helper function `convert24kMonoTo48kStereo()` upsamples response audio for Discord playback by duplicating each sample (24k → 48k) and copying mono to both stereo channels.

**Connection lifecycle:**
- Opened after the user stops speaking (per-request, not persistent).
- 30-second session timeout if no response is generated.
- Closed after `response.done` is received and audio playback completes.

**Error handling:** WebSocket errors and API error events are emitted as `error` events. The orchestrator catches these, plays an error tone, and returns to Idle.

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
  │       Emit 'detection' event → orchestrator → Activated
  │
  └──► FFmpeg resampler (24 kHz mono)
          │
          ▼
       [if state == Activated, same user]
          Orchestrator.forwardAudio(userId, chunk)
          Chunks buffered locally in audioBuffer[]
          │
       [Discord speaking 'end' + 1500ms silence timer]
          │
          ▼
       Orchestrator.handleSpeechEnd(userId)
          Connect to Realtime API WebSocket
          Buffer.concat(audioBuffer) → sendAudio()
          commitAndRespond() → input_audio_buffer.commit + response.create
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
- Detect when the bot is alone in the channel for > 5 minutes → auto-leave (Phase 4).

---

## 7. Knowledge Layer (Phase 3)

### Two Knowledge Types

| Type | Examples | Behavior |
|------|----------|----------|
| **Stable** | Map layouts, quest objectives, runner abilities, lore, faction info | Answer from RAG immediately |
| **Dynamic** | Best weapons, meta builds, "is X nerfed?", patch notes | Supplement RAG with live search |

### RAG Pipeline

```
Offline (scraper):
  Wiki pages → wtf.fetch(title, { domain }) → doc.sections()
    → section chunks (~500 tokens, ~50 token overlap)
    → OpenAI text-embedding-3-small → vector
    → Supabase pgvector upsert (with revision_id for incremental updates)

Online (per query, via function calling):
  Model hears question → calls search_game_knowledge tool
    → retriever embeds the query → pgvector similarity search (top-5, threshold 0.5)
    → return chunk contents as tool result → model speaks grounded answer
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

User speaks:   [──── utterance ────]
                                    │ Discord speaking 'end'
Silence timer:                      [──── 1500ms ────]
                                                      │ timer fires
WS connect:                                           [── connect ──]
                                                                     │ connected
Batch send:                                                          [append+commit+create]
                                                                        │
Realtime API:                                                           [─── generates ───]
                                                                            ▼ first audio delta
Audio convert:                                                          [24k→48k][24k→48k]...
                                                                            ▼
Playback:                                                               [▶▶▶▶▶▶▶▶▶▶▶▶▶▶▶]
```

The key insight: Discord's built-in silence detection reliably determines when the user finishes speaking. The full utterance is then sent as a batch to the Realtime API, which processes audio directly (speech-to-speech), eliminating the STT → text → LLM → text → TTS pipeline. Response audio streams continuously via a `PassThrough` — playback begins with the first audio chunk.

### Optimization Checklist

- [x] Single WebSocket connection for STT + LLM + TTS (Realtime API)
- [x] Discord silence detection for reliable turn-taking (1500ms timer)
- [x] Batch audio send — full utterance delivered as one commit
- [x] Stream response audio via PassThrough — play before full response
- [x] Open Realtime API WebSocket only after speech ends (not during idle)
- [x] Keep FFmpeg resampler processes alive per user
- [ ] Reduce silence timeout (1500ms → 800–1000ms) for faster response
- [ ] Pre-connect WebSocket on wake word detection to save ~400ms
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

**Files implemented:**
- `src/pipeline/realtime.ts` (new) — Realtime API WebSocket client with batch audio send, manual turn detection
- `src/pipeline/orchestrator.ts` (rewritten) — simplified 4-state machine with audio buffering, batch send on speech end
- `src/bot/voice.ts` (updated) — dual resampler pipeline (16 kHz for Porcupine + 24 kHz for buffering) + Discord silence detection (1500ms timer)
- `src/pipeline/audio.ts` (updated) — added `createResampler24kProcess()`
- `src/utils/config.ts` (simplified) — removed Deepgram, ElevenLabs, Anthropic config

**Files removed:**
- `src/pipeline/stt.ts` — replaced by Realtime API
- `src/pipeline/llm.ts` — replaced by Realtime API
- `src/pipeline/tts.ts` — replaced by Realtime API

**Acceptance criteria:**
- [x] Wake word → question → spoken answer works end-to-end
- [x] Bot answers Marathon game questions correctly (from session instructions)
- [x] Bot does not re-trigger on its own voice (Porcupine paused during Speaking)
- [x] Streaming works: audio plays before full response is generated
- [x] End-to-end latency ~1-2s (end of speech → first audio playing)
- [x] Multi-user queue: second user gets queued, served after first completes
- [x] 30 s timeout: if user says wake word but doesn't ask anything, bot returns to Idle
- [x] Error in any pipeline stage → bot returns to Idle gracefully
- [ ] Bot stays stable over a 30-minute session with multiple questions — *pending extended test*

### Phase 3 — Knowledge Layer

**Goal:** Bot answers from a live, searchable knowledge base using function calling, instead of relying on a static system prompt.

**Reference implementations:**
- [SillyTavern-Fandom-Scraper](https://github.com/SillyTavern/SillyTavern-Fandom-Scraper) — TypeScript wiki scraping patterns
- [supabase/headless-vector-search](https://github.com/supabase/headless-vector-search) — pgvector schema and retrieval patterns
- [openai/openai-realtime-agents](https://github.com/openai/openai-realtime-agents) — function calling with Realtime API

**Files to implement:**
- `src/knowledge/retriever.ts` — pgvector retrieval, handles `search_game_knowledge` function calls
- `src/knowledge/scraper.ts` (new) — wiki scraper using `wtf_wikipedia` + embedding pipeline
- `src/pipeline/realtime.ts` — update to register `search_game_knowledge` and `search_live_info` function tools on session, handle `response.function_call_arguments.done` events
- `src/pipeline/orchestrator.ts` — update to route function calls to retriever

**New scripts:**
- `scripts/scrape.ts` — CLI entry point for `npm run scrape`

**New dependencies:**
- `wtf_wikipedia` — MediaWiki content fetching and parsing
- `@supabase/supabase-js` — Supabase client for pgvector queries

**Acceptance criteria:**
- [ ] `npm run scrape` populates Supabase with wiki chunks and embeddings (HNSW index)
- [ ] Asking a Marathon question triggers `search_game_knowledge` function call (verified by logging)
- [ ] Retriever returns relevant chunks and model speaks grounded answers
- [ ] Answers are grounded in wiki content (not hallucinated)
- [ ] Stable questions (map layouts, quest objectives) are answered confidently
- [ ] Dynamic questions (meta, best weapons) trigger `search_live_info` or hedged responses
- [ ] Incremental scrape via `revision_id` comparison only re-processes changed pages
- [ ] Supabase table has correct schema with metadata and HNSW vector index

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
- [ ] `/status` returns current state, queue depth, uptime, average latency
- [ ] Bot recovers from Discord voice disconnection (rejoin or clean exit)
- [ ] Bot recovers from Realtime API transient errors (retry once, then abort gracefully)
- [ ] Latency metrics are logged per-request in structured format
- [ ] Auto-leave if bot is alone in channel for > 5 minutes
- [ ] Bot deploys to a persistent host and stays online across restarts
- [ ] Average end-to-end latency < 1.0 s over 20 test queries
- [ ] No memory leaks over a 2-hour session (monitor heap usage)

---

## 10. Open Decisions

| Decision | Options | Default | Decide By |
|----------|---------|---------|-----------|
| Hosting | Railway / Fly.io / VPS | TBD | Phase 4 — needs persistent process, WebSocket support, US East |
| Wiki refresh frequency | Daily / weekly / on-demand | Daily | Phase 3 — depends on wiki edit frequency post-launch |
| Silence timeout tuning | 800ms / 1000ms / 1500ms | 1500ms | Latency pass — shorter = faster response but risk cutting off mid-sentence |
| Pre-connect WebSocket | On wake word / on speech end | On speech end | Latency pass — pre-connecting saves ~400ms |
| Custom wake word | Train "Hey Relay" via Picovoice Console | `porcupine` (built-in, for testing) | Before Phase 3 — train and deploy `.ppn` file |

### Resolved Decisions

| Decision | Resolution | Rationale |
|----------|-----------|-----------|
| STT / LLM / TTS architecture | OpenAI Realtime API (single service) | Eliminated latency from chained STT→LLM→TTS pipeline. |
| LLM provider | OpenAI (via Realtime API) | Realtime API requires OpenAI. Previous Anthropic/OpenAI switchable approach was dropped. |
| TTS provider | OpenAI (via Realtime API) | Built into Realtime API. ElevenLabs had free-tier voice restrictions. |
| STT provider | OpenAI (via Realtime API) | Built into Realtime API. Deepgram had endpointing issues with Discord open-mic audio. |
| Turn detection | Client-side (Discord silence detection + 1500ms timer), `turn_detection: null` in API | Semantic VAD failed with batch-buffered audio. Discord's `speaking` events + silence timer proved reliable. Reference implementation (Emmanuek5) confirmed this approach. |
| Realtime API voice | `ash` | Tested during Phase 2. `nova` was not a valid Realtime API voice. Available options: `alloy`, `ash`, `ballad`, `coral`, `echo`, `sage`, `shimmer`, `verse`. |
| Audio delivery | Batch (buffer → commit → response.create) | Continuous streaming + semantic VAD failed because the WebSocket connection takes ~1.2s to establish, causing the API to miss the user's utterance. Batch approach adapted from reference implementation. |

---

## 11. Configuration Reference

| Variable | Required | Phase | Type | Default | Description |
|----------|----------|-------|------|---------|-------------|
| `DISCORD_BOT_TOKEN` | Yes | 1 | string | — | Discord bot token |
| `DISCORD_CLIENT_ID` | Yes | 1 | string | — | Discord application ID |
| `PICOVOICE_ACCESS_KEY` | Yes | 1 | string | — | Picovoice API key for Porcupine |
| `OPENAI_API_KEY` | Yes | 2 | string | — | OpenAI API key (Realtime API + embeddings in Phase 3) |
| `OPENAI_REALTIME_VOICE` | No | 2 | string | `ash` | Voice for Realtime API responses (`alloy`, `ash`, `ballad`, `coral`, `echo`, `sage`, `shimmer`, `verse`) |
| `SUPABASE_URL` | Yes | 3 | string | — | Supabase project URL |
| `SUPABASE_SECRET_KEY` | Yes | 3 | string | — | Supabase secret key (`sb_secret_...`) |
| `LOG_LEVEL` | No | 4 | `'debug'` \| `'info'` \| `'warn'` \| `'error'` | `'info'` | Minimum log level |

---

*Spec compiled: 2026-03-18 | Last updated: 2026-03-18 (Phase 2 complete — batch audio, Discord silence detection) | Status: Active*
