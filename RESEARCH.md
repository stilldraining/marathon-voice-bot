# Discord Voice Pipeline — Research Brief
**Topic:** Building a real-time conversational AI voice bot for Discord  
**Use case:** Bot joins voice channel → listens for wake word → STT → LLM (game knowledge) → TTS → playback  
**Game context:** Marathon (Bungie, extraction shooter, release March 5 2026)  
**Date:** 2026-03-18

---

## 1. Discord.js Voice Capabilities

### Package: `@discordjs/voice`
- **Current version:** Part of the discord.js monorepo. Active development. Node.js 16.0.0+ required.
- **npm:** `npm install @discordjs/voice`
- **Docs:** https://discord.js.org/#/docs/voice
- **GitHub:** https://github.com/discordjs/voice

### Audio Receive — How It Works

The bot **can** receive individual per-user audio streams. This is the core capability needed.

```js
// Must join with selfDeaf: false to receive audio
const voiceConnection = joinVoiceChannel({ ..., selfDeaf: false });

// Subscribe to a specific user's audio stream (returns Opus packets)
const opusStream = voiceConnection.receiver.subscribe(userId, {
  end: {
    behavior: EndBehaviorType.AfterSilence,
    duration: 500, // ms of silence before stream closes
  },
});

// Decode Opus → PCM using @discordjs/opus + prism-media
const opusDecoder = new prism.opus.Decoder({
  frameSize: 960,
  channels: 2,
  rate: 48000,
});
opusStream.pipe(opusDecoder); // → 48kHz stereo s16le PCM
```

**Key parameters:**
- Discord sends audio at **48kHz, stereo, Opus-encoded**
- Decoded PCM is **signed 16-bit little-endian (s16le)**
- Most STT APIs expect **16kHz mono** — requires downsampling via FFmpeg or a resampler
- `EndBehaviorType.AfterSilence` closes stream after N ms of silence (natural VAD trigger)
- `EndBehaviorType.Manual` keeps stream open until explicitly ended (needed for continuous wake word listening)

**Required dependencies:**
```
npm install @discordjs/voice @discordjs/opus prism-media
# Plus one of: sodium / tweetnacl / libsodium-wrappers (encryption)
# Plus: ffmpeg-static OR system FFmpeg (for transcoding)
```

### Limitations and Caveats

1. **Audio receive is undocumented by Discord** — the README explicitly states: *"Audio receive is not documented by Discord so stable support is not guaranteed."* It works in practice but Discord could break it.
2. **Each user is a separate stream** — you subscribe per `userId`. This is actually ideal: you can track who said the wake word.
3. **speaking events** — `receiver.speaking.on('start', userId => ...)` fires when Discord's VAD detects speech. Use this to trigger subscription rather than always-subscribing all users.
4. **Simultaneous receive/playback** — Discord.js handles both simultaneously. No known hard limit in the library; resource constraints are on the host machine (CPU for Opus decode).
5. **48kHz → 16kHz conversion** — pipe through FFmpeg: `ffmpeg -f s16le -ar 48000 -ac 2 -i pipe:0 -ar 16000 -ac 1 -f s16le pipe:1`

### Audio Pipeline (Discord → STT)

```
Discord Voice Channel
  → @discordjs/voice (Opus stream, per user)
  → prism-media OpusDecoder (48kHz stereo PCM)
  → FFmpeg resampler (16kHz mono PCM)
  → STT API (WebSocket streaming)
```

**Resources:**
- https://github.com/discordjs/voice/releases (changelogs)
- https://github.com/kmatic/Voice-Recognition-Discord-Bot (working example with Porcupine)
- https://github.com/widavies/VocalCord (full STT+TTS Discord bot, Java but useful reference)

---

## 2. Real-Time STT Options

### Comparison Table

| Provider | Model | Streaming | Latency (TTFB) | Cost/hr | Language Support |
|----------|-------|-----------|-----------------|---------|-----------------|
| **Deepgram** | Nova-3 | ✅ WebSocket | ~200–300ms | ~$0.46/hr ($0.0077/min) | 45+ languages |
| **Deepgram** | Nova-2 | ✅ WebSocket | ~250–350ms | ~$0.35/hr ($0.0058/min) | 36+ languages |
| **OpenAI** | GPT-4o Transcribe | ✅ (gpt-4o-realtime) | ~500–800ms | ~$6/hr | 57 languages |
| **OpenAI** | Whisper v2 | ❌ Batch only | 1–5s (post-process) | ~$0.36/hr | 57 languages |
| **Google** | Chirp 2 | ✅ WebSocket | ~300–500ms | ~$1.44/hr | 100+ languages |
| **AssemblyAI** | Universal 2 | ✅ WebSocket | ~300ms | ~$0.45/hr | 99 languages |

### Deepgram Deep Dive (Front-Runner)

**Nova-3** (current flagship as of early 2026):
- $0.0077/min pay-as-you-go ($0.0065/min Growth plan)
- True streaming via WebSocket — transcription begins before utterance is complete
- Interim results (partials) + final results
- Latency: **200–300ms from end of utterance to final transcript**
- Keyterm Prompting feature: boost accuracy for domain-specific terms (e.g., "Marathon," "Locus," "extraction")
- Speaker diarization available (+addon cost)

**Nova-2** (slightly cheaper, still excellent):
- $0.0058/min ($0.35/hr)
- Nearly as accurate as Nova-3 for English
- Same streaming support

**Deepgram WebSocket connection:**
```js
const { createClient, LiveTranscriptionEvents } = require('@deepgram/sdk');
const deepgram = createClient(process.env.DEEPGRAM_API_KEY);
const live = deepgram.listen.live({
  model: 'nova-3',
  language: 'en-US',
  smart_format: true,
  interim_results: true,
  endpointing: 300, // ms of silence = end of utterance
});
// Pipe PCM audio chunks to live.send(audioChunk)
```

### Why Not Whisper for Real-Time

OpenAI Whisper (standard API) processes audio in **30-second chunks** — fundamentally batch-oriented. This means:
- You must buffer speech, then send → adds 1–5s latency
- No interim results
- **Not suitable for real-time wake word → respond flow**

OpenAI's *gpt-4o-realtime* API does streaming but costs ~$6/hr and is primarily designed for the full speech-to-speech pipeline (bypassing text). Worth evaluating if you want an alternative to the STT+LLM+TTS cascade.

### Google Cloud Speech-to-Text

- Streaming via gRPC/WebSocket ✅
- Chirp 2: most accurate but most expensive (~$1.44/hr)
- Setup complexity is higher than Deepgram (GCP auth, proto buffers)
- Good choice only if already deep in GCP ecosystem

### Recommendation

**Use Deepgram Nova-3** with streaming WebSocket.  
- Best latency + cost for real-time use  
- `endpointing` parameter handles silence detection for you  
- `keyterm_prompting` is a killer feature for game-specific vocabulary  
- $200 free credit on signup covers extensive testing

---

## 3. TTS Comparison

### Comparison Table

| Provider | Model | TTFB | Streaming | Cost | Voices | Quality |
|----------|-------|------|-----------|------|--------|---------|
| **ElevenLabs** | Flash v2.5 | ~75ms | ✅ | ~$0.18/1k chars (0.5 credits) | 1000+ + cloning | ★★★★★ |
| **ElevenLabs** | Multilingual v3 | ~200ms | ✅ | ~$0.30/1k chars (1 credit) | 1000+ + cloning | ★★★★★ |
| **Deepgram** | Aura-2 | <200ms | ✅ | $0.030/1k chars | ~30 voices | ★★★★ |
| **Deepgram** | Aura-1 | <200ms | ✅ | $0.0150/1k chars | ~30 voices | ★★★ |
| **OpenAI** | GPT-4o mini TTS | ~250ms | ✅ | $0.015/1k chars | 6 voices | ★★★★ |
| **OpenAI** | TTS-1-HD | ~400ms | ✅ | $0.030/1k chars | 6 voices | ★★★★ |
| **Cartesia** | Sonic 2.0 | <100ms | ✅ | ~$0.08/1k chars | 100+ + cloning | ★★★★ |

**Notes on ElevenLabs pricing:** Credits-based. ~$1/1k chars on Creator plan. Flash models get 0.5x discount = ~$0.50/1k chars. API access requires at least Starter plan ($5/mo).

### For the Discord Voice Bot Use Case

**Latency matters more than voice quality** for in-game real-time conversation. Target: TTS starts playing within 200ms of LLM first token.

**Recommendation: ElevenLabs Flash v2.5**
- 75ms TTFB is industry-leading (per ElevenLabs' own benchmark, Dec 2024)
- High voice quality — better than Deepgram Aura for expressiveness
- Streaming output: pipe audio chunks directly to Discord as they arrive
- 30+ languages
- Caveat: slightly higher cost than Deepgram Aura

**Budget option: Deepgram Aura-2**
- Sub-200ms TTFB
- $0.030/1k chars (vs ElevenLabs Flash ~$0.50/1k chars — **17x cheaper**)
- English and Spanish only — fine for English-only game bot
- Less expressive but perfectly functional for quick game info responses
- Same Deepgram SDK, easy integration if already using Deepgram for STT

**If you want maximum quality and don't mind latency: Cartesia Sonic**
- Ultra-low latency with excellent voice quality
- Voice cloning capability (could clone a game character voice)
- Less widely used, smaller community

**OpenAI TTS** — Good quality but 250ms+ TTFB makes it slower than alternatives. Avoid for real-time.

### Streaming TTS to Discord

```js
// ElevenLabs streaming example
const { ElevenLabsClient } = require('elevenlabs');
const client = new ElevenLabsClient({ apiKey: process.env.ELEVENLABS_API_KEY });

const audioStream = await client.textToSpeech.convertAsStream(voiceId, {
  text: llmResponse,
  model_id: 'eleven_flash_v2_5',
  output_format: 'opus_48000', // Discord-native format
});

// Pipe to @discordjs/voice AudioPlayer via createAudioResource
const resource = createAudioResource(audioStream);
player.play(resource);
```

---

## 4. Wake Word Detection

### The Problem

Discord's `receiver.speaking` event is Discord's own VAD — it fires when *any* speech is detected from a user. This means:
- You'd receive audio for all speech, not just when the bot's name is spoken
- Need a layer to distinguish "Hey Marathon" from general team chat

### Options

#### Option A: Picovoice Porcupine (Recommended)

On-device wake word engine with Node.js support.

**How it works:**
- Accepts 16-bit mono PCM at 16kHz
- Processes in fixed-size frames (512 samples = 32ms per frame)
- Emits detection event when wake word is heard
- Runs entirely in-process — no network latency, no API cost

**Integration with Discord:**
```
Discord Opus Stream
  → Decode to 48kHz stereo PCM
  → Resample to 16kHz mono (FFmpeg)
  → Split into 512-sample frames
  → Porcupine.process(frame) → detection event
  → On detection: start buffering for STT
```

**Cost:** Free for personal/dev use. Commercial license required for production at scale.  
**Custom wake words:** Picovoice console lets you train custom wake words (e.g., "Hey Marathon"). Free tier: up to 3 custom wake words.  
**Package:** `@picovoice/porcupine-node` — works on Node.js 18+  
**GitHub:** https://github.com/Picovoice/porcupine  
**Existing Discord integration:** https://github.com/kmatic/Voice-Recognition-Discord-Bot (working proof-of-concept)

**Key constraint:** Porcupine needs **16kHz mono**. Discord sends 48kHz stereo. Must resample — add FFmpeg to the pipeline.

#### Option B: Always-On Deepgram + Keyword Filter

Run Deepgram streaming on all audio, check transcripts for wake phrase.

```
All audio → Deepgram streaming → interim results → check for "hey marathon" → trigger
```

**Pros:** No additional library, wake word can be a full phrase  
**Cons:** Costs money for all audio (even idle chatter), adds ~200-300ms to detection  
**Cost:** ~$0.0077/min per user, even when nothing relevant is said

#### Option C: WebRTC VAD + Silence Detection

Use `@discordjs/voice`'s built-in `speaking` events as the primary trigger, then run a lighter local check.

`EndBehaviorType.AfterSilence` is already a form of VAD — it captures a complete utterance. The limitation is you need to decide *before* silence whether to process the audio.

**Hybrid approach (recommended):**
1. Use `receiver.speaking.on('start')` as the trigger to subscribe to a user
2. Run Porcupine on the incoming audio stream
3. If wake word detected → switch subscription to `EndBehaviorType.AfterSilence` and pipe to STT
4. If no wake word → discard audio when silence detected

#### Recommendation: Porcupine (Option A)

- Zero API cost for wake word detection
- Sub-20ms detection latency (in-process)
- Custom wake word "Hey Marathon" or "Marathon" is feasible
- Node.js SDK is mature
- Proven in Discord voice bot context (kmatic's project above)

---

## 5. Existing Projects & References

### GitHub Projects

| Project | Stack | Notes |
|---------|-------|-------|
| [kmatic/Voice-Recognition-Discord-Bot](https://github.com/kmatic/Voice-Recognition-Discord-Bot) | Node.js, Porcupine, discord.js | Wake word detection in Discord; most directly relevant |
| [widavies/VocalCord](https://github.com/widavies/VocalCord) | Java, Porcupine, discord.py | Full pipeline: Porcupine → STT → TTS. Confirms Porcupine is the standard choice |
| [Lotthar/voice-to-gpt](https://github.com/Lotthar/voice-to-gpt) | Node.js, OpenAI Whisper, GPT | Discord voice → Whisper → GPT → TTS playback. Batch (not real-time) but good reference |
| [antjpcdrogas/chatGPTVoiceDiscBot](https://github.com/antjpcdrogas/chatGPTVoiceDiscBot) | Python, ChatGPT, gTTS | Voice Q&A bot; Python but architecture is instructive |
| [Olical/snowball](https://github.com/Olical/snowball) | Clojure, Porcupine, GCP | Voice activated Discord bot on GCP |
| [modal-projects/open-source-av-ragbot](https://github.com/modal-projects/open-source-av-ragbot) | Python, Pipecat, Modal | 1-second E2E latency using open models — best latency benchmark available |

### Frameworks Worth Knowing

**Pipecat** (https://github.com/pipecat-ai/pipecat) — Python voice AI framework from Daily.co. Not Discord-specific but handles STT/LLM/TTS orchestration, VAD, interruption handling. If the team is comfortable with Python, this could accelerate development. Works with Deepgram, ElevenLabs, OpenAI, etc. Has been demonstrated at sub-1s E2E latency.

### Tutorials/Posts

- [Modal blog: One-Second Voice-to-Voice Latency](https://modal.com/blog/low-latency-voice-bot) — Best technical reference for latency optimization
- [Twilio guide: Core Latency in AI Voice Agents](https://www.twilio.com/en-us/blog/developers/best-practices/guide-core-latency-ai-voice-agents) — Latency breakdown by component
- [Deepgram blog: Nova-2 announcement](https://deepgram.com/learn/nova-2-speech-to-text-api) — STT benchmarks

---

## 6. Wiki Scraping for Marathon Game Knowledge

### Marathon Wiki Status

The game released March 5, 2026. The primary wiki is:
- **CyberAcme Wiki:** https://www.marathonwiki.com — MediaWiki-based, named after the in-game AI corporation
- **Wikipedia page:** https://en.wikipedia.org/wiki/Marathon_(2026_video_game)

As of research date (March 18, 2026 — 13 days post-launch), the wiki is actively being built but likely incomplete. Content will grow significantly in the weeks following launch.

### Wiki Structure

MarathonWiki is a standard MediaWiki instance. Structure:
- **Runners/Characters** — Blackbird, Glitch, Locus, Void (playable runners)
- **Factions** — Arachne, CyberAcme, MIDA, NuCaloric
- **Gameplay** — Extraction mechanics, maps, weapons, enemies
- **Lore/Narrative** — ARG content, story context

**Fandom may also host a wiki** — check `marathon.fandom.com`.

### Scraping Approach

#### Option A: MediaWiki API (Best)

All MediaWiki sites expose a built-in REST API:
```
https://www.marathonwiki.com/api.php?action=query&list=allpages&format=json
https://www.marathonwiki.com/api.php?action=parse&page=Blackbird&format=json
```

Use the API to:
1. List all pages (`action=query&list=allpages`)
2. Fetch page content as parsed HTML or wikitext
3. Convert wikitext → markdown using a library like `wtf_wikipedia` (npm)

**Tools:**
- `wtf_wikipedia` — parses wikitext to clean text/JSON: https://github.com/spencermountain/wtf_wikipedia
- `moodlehq/wiki-rag` — purpose-built MediaWiki → RAG pipeline: https://github.com/moodlehq/wiki-rag
- `tylertitsworth/multi-mediawiki-rag` — MediaWiki XML dump → Chroma + LangChain: https://github.com/tylertitsworth/multi-mediawiki-rag

#### Option B: XML Dump

Fandom/MediaWiki wikis allow full XML data dumps. Download once, process offline:
```
https://www.marathonwiki.com/Special:Export
```

Then use `MWDumpLoader` (LangChain) to load pages into a vector store.

#### Option C: Direct HTTP Scraping

For non-MediaWiki sections or Fandom's rendered HTML. Use `cheerio` or `playwright` with careful rate limiting. Respect `robots.txt`.

### RAG Pipeline Design

```
Wiki content (MediaWiki API or XML dump)
  ↓ Parse wikitext → clean text chunks (~500 tokens each)
  ↓ Embed with text-embedding-3-small (OpenAI) or similar
  ↓ Store in vector DB (Pinecone / Supabase pgvector / Chroma)
  
At query time:
  User question → embed → similarity search → retrieve top-K chunks
  → Inject into LLM system prompt as context
  → LLM generates answer grounded in wiki content
```

**Key RAG considerations for game wikis:**
1. **Chunk by section, not page** — game pages often have infoboxes, tables, and long lists. Chunk by heading section.
2. **Preserve structured data** — weapon stats, character stats are best kept as tables, not free text
3. **Metadata for filtering** — tag chunks with `type: weapon | character | mechanic | lore` to enable filtered retrieval
4. **Incremental updates** — wiki will grow daily post-launch. Build a scheduled refresh pipeline (daily or weekly)
5. **Wikitext cleanup** — strip templates, category links, image links before embedding

**Recommended stack:**
- Scraper: MediaWiki API + `wtf_wikipedia`
- Embeddings: OpenAI `text-embedding-3-small` (cheap, good)
- Vector DB: Supabase pgvector (already likely in stack) or Pinecone
- Retrieval: LangChain or custom similarity search

---

## 7. End-to-End Latency Budget

### Component Breakdown

| Component | Estimated Latency | Notes |
|-----------|------------------|-------|
| Discord audio receive + Opus decode | ~20–40ms | In-process, minimal |
| Resample 48kHz → 16kHz (FFmpeg) | ~5–10ms | Streaming, low latency |
| Wake word detection (Porcupine) | <20ms | In-process per 32ms frame |
| STT — Deepgram Nova-3 streaming | 200–300ms | From end of utterance to final transcript |
| LLM inference (first token) — GPT-4o | 300–600ms | Varies by load, prompt length |
| LLM inference (first token) — GPT-4o-mini | 150–350ms | Faster, slightly lower quality |
| TTS first byte — ElevenLabs Flash v2.5 | ~75–100ms | From text sent to audio received |
| TTS first byte — Deepgram Aura-2 | ~150–200ms | Slightly slower |
| Discord audio playback start | ~50–100ms | Buffer + encoding |
| **Total (optimistic, streaming)** | **~800ms–1.3s** | |
| **Total (realistic, mid-tier)** | **~1.2s–2.0s** | |
| **Total (pessimistic, slow LLM)** | **~2.0s–3.5s** | |

**Twilio real-world benchmark (Dec 2025):** Audio to edge (40ms) + buffering (30ms) + decoding (25ms) → STT (350ms) → LLM (375ms) → TTS (100ms) = **~920ms before playback starts**

**Modal's achievement (Nov 2025):** Sub-1s E2E using open models on fast GPU infrastructure.

### Optimization Strategies

1. **Stream everything** — Don't wait for full LLM response to start TTS. Pipe LLM token stream → TTS chunk → Discord playback concurrently.
2. **Sentence-level TTS streaming** — Split LLM output by sentence. Send each sentence to TTS as it completes. Discord starts playing the first sentence while the bot is still generating the second.
3. **Use gpt-4o-mini for simple queries** — ~200ms faster first token than gpt-4o. Reserve gpt-4o for complex lore questions.
4. **Preheat connections** — Keep WebSocket connections to Deepgram and ElevenLabs alive (reconnect on demand adds 100–300ms).
5. **VAD endpointing** — Deepgram's `endpointing: 300` means it sends final transcript 300ms after last speech. Can tune down to 200ms for snappier response at risk of cutting off trailing words.
6. **Host co-location** — Run the bot on a cloud server close to Discord's voice servers (US East or EU West) and close to Deepgram/ElevenLabs API endpoints.

### What's Acceptable for In-Game Conversation?

- **< 1.5s**: Feels responsive, conversational. Target this.
- **1.5s – 2.5s**: Noticeable but acceptable for a game assistant (not a conversation partner).
- **> 2.5s**: Starts feeling like "waiting for a search result," not a voice conversation.

**Verdict:** With Deepgram Nova-3 + GPT-4o-mini + ElevenLabs Flash v2.5 + streaming pipeline, **1.0–1.5s is achievable**. This is good enough for in-game "ask a question, get an answer" use. For real conversation-feel, optimize toward the sub-1s target using streaming and sentence-level chunking.

---

## Recommended Stack Summary

| Layer | Choice | Rationale |
|-------|--------|-----------|
| **Discord audio** | `@discordjs/voice` v0.17+ | Only viable option for Node.js; per-user stream support confirmed |
| **Opus decode** | `@discordjs/opus` + `prism-media` | Standard, well-documented |
| **Resample** | `ffmpeg-static` (piped) | 48kHz→16kHz required for STT and Porcupine |
| **Wake word** | Picovoice Porcupine (`@picovoice/porcupine-node`) | Zero-cost, <20ms in-process detection, custom wake word "Hey Marathon" |
| **STT** | Deepgram Nova-3 (WebSocket streaming) | 200–300ms latency, game-specific keyterm boosting, $0.46/hr |
| **LLM** | GPT-4o-mini (for speed) / GPT-4o (for complex queries) | Streaming output; use with RAG context from Marathon wiki |
| **TTS** | ElevenLabs Flash v2.5 | 75ms TTFB, streaming, best quality-latency tradeoff |
| **TTS fallback** | Deepgram Aura-2 | 17x cheaper if cost becomes an issue, English-only fine for this use case |
| **Game knowledge** | RAG on MarathonWiki via MediaWiki API | wtf_wikipedia for parsing, pgvector/Pinecone for retrieval |
| **Vector DB** | Supabase pgvector | Likely already in stack; simpler ops than dedicated vector DB |
| **Embeddings** | OpenAI text-embedding-3-small | $0.02/1M tokens, good quality, fast |

### Architecture Diagram (Conceptual)

```
Discord Voice Channel
  │
  ▼ [per-user Opus stream, selfDeaf: false]
@discordjs/voice
  │
  ▼ [Opus → 48kHz stereo PCM]
prism-media OpusDecoder
  │
  ├─[16kHz mono PCM]──► Porcupine Wake Word Detection ──► [wake word detected?]
  │                                                              │
  │                                                      Yes ◄──┤
  │                                                              │
  ▼ [on wake word: pipe utterance]                              │
Deepgram Nova-3 (WebSocket)  ◄────────────────────────────────┘
  │
  ▼ [transcript]
LLM (GPT-4o-mini + RAG context)
  │
  ▼ [streaming text tokens, sentence-chunked]
ElevenLabs Flash v2.5 (streaming)
  │
  ▼ [audio chunks]
@discordjs/voice AudioPlayer → Discord Voice Channel
```

### Key Links

- `@discordjs/voice` docs: https://discord.js.org/#/docs/voice
- Deepgram Node SDK: https://github.com/deepgram/deepgram-node-sdk
- Deepgram pricing: https://deepgram.com/pricing
- Picovoice Porcupine Node.js: https://picovoice.ai/docs/quick-start/porcupine-nodejs/
- ElevenLabs Flash announcement: https://elevenlabs.io/blog/meet-flash
- MarathonWiki: https://www.marathonwiki.com
- Reference project (wake word + Discord): https://github.com/kmatic/Voice-Recognition-Discord-Bot
- Reference project (full pipeline): https://github.com/Lotthar/voice-to-gpt
- Latency benchmark: https://modal.com/blog/low-latency-voice-bot
- Pipecat framework: https://github.com/pipecat-ai/pipecat

---

*Research compiled: 2026-03-18 | Status: Complete*
