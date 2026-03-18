# Discord Voice Agents — Project Brief

**Created:** 2026-03-18
**Status:** Scoped — ready to build
**Research:** `shared/research/discord-voice-pipeline/BRIEF.md`

---

## Problem

When playing Marathon (or any complex game), you constantly need information — where's this resource, what's the best loadout, how does this mechanic work. Alt-tabbing to a wiki breaks flow. Asking teammates interrupts them. You need a voice you can just ask, in the channel, while playing.

Nothing like this exists as a polished product. There are fragments on GitHub (wake word bots, STT→GPT pipelines) but nobody has shipped a complete, low-latency, domain-expert voice bot for Discord.

## Product

A Discord bot that joins your voice channel and answers questions about a specific game domain by voice. You say the wake word, ask your question, and get a spoken answer — all while staying in-game.

**First agent:** Marathon specialist — covers weapons, builds, maps, mechanics, quests, lore.

**Future agents:** Same pipeline, different knowledge layers. Other games, study tutors, general assistant. The architecture is domain-agnostic by design.

## Product Potential

If the Marathon bot works well:
- Other players add it to their servers (Discord bot marketplace)
- Same pattern extends to any game with a wiki
- Monetisation: per-server subscription or usage-based pricing
- Differentiation: voice-first (not text chat commands), low latency, deep domain knowledge

---

## Architecture

```
Discord Voice Channel
  │
  ▼ [per-user Opus stream]
@discordjs/voice (selfDeaf: false)
  │
  ▼ [48kHz stereo PCM]
prism-media Opus Decoder
  │
  ▼ [resample to 16kHz mono via FFmpeg]
  │
  ├──► Porcupine Wake Word Detection ("Hey Marathon")
  │         │
  │    [wake word detected]
  │         │
  │         ▼
  │    Buffer utterance until silence
  │         │
  ▼         ▼
Deepgram Nova-3 (WebSocket streaming)
  │
  ▼ [transcript]
LLM (Claude / GPT-4o-mini) + RAG context from Marathon wiki
  │
  ▼ [streaming text, sentence-chunked]
ElevenLabs Flash v2.5 (streaming TTS)
  │
  ▼ [audio chunks → Opus]
@discordjs/voice AudioPlayer → Discord Voice Channel
```

### Pipeline States

1. **Idle** — Porcupine listening on all subscribed user streams. No API costs.
2. **Activated** — Wake word detected. Buffering speech, streaming to Deepgram.
3. **Processing** — Transcript received. LLM generating response with RAG context.
4. **Speaking** — TTS audio streaming to Discord. Mic suppression active (don't re-trigger on own voice).
5. **Cooldown** — Brief window after speaking before returning to Idle.

---

## Technical Decisions

### Locked

| Decision | Choice | Rationale |
|----------|--------|-----------|
| Runtime | Node.js + TypeScript | Already in stack, discord.js is the best Discord voice library |
| Discord library | discord.js + @discordjs/voice | Per-user audio receive, active maintenance, Node.js native |
| Wake word | Picovoice Porcupine | In-process (<20ms), zero API cost, custom wake words, proven in Discord bots |
| STT | Deepgram Nova-3 (streaming) | 200-300ms latency, $0.46/hr, keyterm boosting for game vocab |
| TTS | ElevenLabs Flash v2.5 | 75ms TTFB, best quality-to-latency ratio, streaming output |
| Knowledge store | Supabase pgvector | Already in stack, good enough for this scale |
| Embeddings | OpenAI text-embedding-3-small | Cheap, fast, good quality |

### Open (decide during build)

| Decision | Options | Notes |
|----------|---------|-------|
| LLM | Claude Sonnet vs GPT-4o-mini | Test both for speed + answer quality with game context |
| Hosting | Railway / Fly.io / VPS | Needs persistent process (not serverless). Co-locate near Discord voice servers |
| Wiki refresh frequency | Daily / weekly / on-demand | Wiki is young (13 days post-launch), content growing fast |
| Voice character | ElevenLabs preset vs custom clone | Could clone a game-appropriate voice for personality |
| Multi-user handling | Queue vs reject vs concurrent | What happens when two users say the wake word? |

---

## Knowledge Layer

### Two Types of Knowledge

Not all game knowledge ages the same way. The bot needs to handle both:

**Stable knowledge** — facts that don't change between patches:
- Map layouts, extraction points, zone names
- Quest objectives and contract requirements
- Resource/material locations
- Runner abilities and base stats
- Game mechanics (how extraction works, economy systems)
- Lore, factions, story

**Dynamic knowledge** — facts that shift with balance patches and meta evolution:
- Best weapons / current meta
- Weapon tier lists and balance state
- Optimal loadouts and builds
- "Is X still broken/nerfed?"
- Patch notes and recent changes

### Answer Modes

The LLM needs to classify each question and respond accordingly:

1. **Confident answer** — stable fact, answer from knowledge base immediately. Fast path (~1-1.5s).
2. **Live lookup** — meta-dependent or low confidence. Bot says "let me check" and searches Reddit/wiki/patch notes in real-time before answering. Slower path (~3-5s) but accurate.
3. **Correction handling** — if a user says "that's wrong," the bot verifies against live sources rather than doubling down on stale info.

This means the LLM layer needs tool-use capability — it can decide to call a search tool mid-response when it's not confident or when the question is inherently meta-dependent.

### Data Sources
- **Fandom Wiki** (marathonthegame.fandom.com) — most active wiki, community-maintained
- **MarathonWiki** (marathonwiki.com) — MediaWiki-based, REST API available
- **Reddit** (r/marathon, r/extractionshooter) — meta discussions, tips, patch reactions
- **Gaming publications** — PC Gamer, IGN, etc. for patch notes and guides
- Scrape via MediaWiki API → parse with `wtf_wikipedia` → chunk by section (~500 tokens)
- Tag chunks with metadata: `type` (weapon | character | mechanic | map | quest | lore), `stability` (stable | dynamic)

### RAG Pipeline
1. Scrape wikis + curate game data → clean text chunks
2. Embed with text-embedding-3-small
3. Store in Supabase pgvector table with stability tags
4. At query time: embed user question → similarity search (top-5) → inject as LLM context
5. Scheduled refresh (daily) for wiki content
6. For dynamic questions: supplement RAG with live web search (Reddit, patch notes)

### Research Base
Comprehensive game knowledge doc already compiled: `shared/research/marathon-game-knowledge/BRIEF.md`
- All 7 runners with abilities and tier rankings
- All 28 weapons ranked with meta notes
- All 4 maps with zones and mechanics
- All 6 factions with lore and progression
- Full economy, progression, and strategy coverage
- 18 common player questions answered, ~40 term glossary
- Can serve as initial system prompt knowledge for MVP, but must be supplemented with live lookup for meta questions

---

## Latency Budget

| Component | Target | Notes |
|-----------|--------|-------|
| Wake word detection | <20ms | Porcupine in-process |
| Audio resample + pipe | <10ms | FFmpeg streaming |
| STT (Deepgram) | 200-300ms | From end of utterance to transcript |
| LLM first token | 150-400ms | Depends on model choice + prompt size |
| TTS first byte (ElevenLabs) | 75-100ms | Streaming, sentence-chunked |
| Discord playback start | 50-100ms | Buffer + encode |
| **Total E2E** | **~1.0-1.5s** | Wake word to first audio playback |

### Key Optimisations
- Stream everything — don't wait for full LLM response before starting TTS
- Sentence-level TTS chunking — play sentence 1 while generating sentence 2
- Keep WebSocket connections alive (Deepgram, ElevenLabs) — reconnect adds 100-300ms
- Deepgram `endpointing: 300` — configurable silence detection threshold

---

## MVP Scope

### In (v0.1)
- [ ] Bot joins a voice channel on command (!join / slash command)
- [ ] Porcupine wake word detection ("Hey Marathon") on all users in channel
- [ ] Deepgram streaming STT after wake word activation
- [ ] LLM response with game knowledge (start with system prompt, add RAG later)
- [ ] ElevenLabs streaming TTS playback to Discord
- [ ] Bot leaves on command (!leave / slash command)
- [ ] Basic error handling and reconnection
- [ ] Single server, single channel at a time

### Out (later)
- [ ] Multi-server support
- [ ] RAG pipeline with wiki scraping
- [ ] Multiple voice options
- [ ] Conversation memory (follow-up questions)
- [ ] Usage tracking and rate limiting
- [ ] Dashboard / admin panel
- [ ] Monetisation infrastructure
- [ ] Other game knowledge bases

---

## Cost Estimate (per hour of active use)

| Service | Cost/hr | Notes |
|---------|---------|-------|
| Deepgram Nova-3 | ~$0.46 | Only during active STT (post-wake-word) |
| ElevenLabs Flash | ~$0.50-1.00 | Per 1k chars of response, varies by verbosity |
| LLM (GPT-4o-mini) | ~$0.10-0.30 | Per query, depends on context size |
| LLM (Claude Sonnet) | ~$0.20-0.50 | Higher quality, slightly more expensive |
| Supabase | ~free | Within free tier for this scale |
| **Total per active hour** | **~$1-2** | Wake word means STT/TTS only runs when asked |

Wake word activation is the key cost control — Porcupine runs locally at zero cost, so idle time in a voice channel costs nothing.

---

## Build Plan

### Phase 1 — Audio Pipeline (proof of concept)
Get a bot into a Discord voice channel that can hear a user speak and play back audio. No intelligence yet.
- Discord bot setup + @discordjs/voice
- Join/leave commands
- Audio receive → decode → resample pipeline
- Porcupine wake word integration
- Audio playback test (play a static audio file on wake word)

### Phase 2 — Voice Loop (STT → LLM → TTS)
Wire up the intelligence. Bot hears a question, thinks, and answers.
- Deepgram streaming integration
- LLM integration with game knowledge system prompt
- ElevenLabs streaming TTS
- End-to-end: wake word → transcribe → respond → speak
- Mic suppression during bot speech

### Phase 3 — Knowledge Layer
Make the bot actually smart about Marathon.
- Wiki scraper (MediaWiki API + wtf_wikipedia)
- Embedding pipeline + Supabase pgvector
- RAG retrieval integration
- Curated system prompt with core game data
- Test with real Marathon questions

### Phase 4 — Polish & Deploy
Make it reliable and deployable.
- Error handling, reconnection logic
- Latency optimisation (streaming, connection pooling)
- Deploy to persistent hosting
- Invite flow for other servers
- Basic usage logging

---

## Key Risks

| Risk | Impact | Mitigation |
|------|--------|------------|
| Discord breaks audio receive (undocumented API) | Project dead | Monitor discord.js releases, have fallback plan |
| Latency too high for good UX | Bot feels sluggish | Stream everything, optimise each component |
| Marathon wiki too sparse for good answers | Bot gives bad info | Supplement with curated data, community sources |
| Cost per hour too high for free product | Can't scale | Wake word keeps idle costs at zero; optimise response length |
| ElevenLabs rate limits at scale | Playback failures | Deepgram Aura-2 as fallback TTS (17x cheaper) |

---

## References

- Research brief: `shared/research/discord-voice-pipeline/BRIEF.md`
- Existing project (wake word + Discord): https://github.com/kmatic/Voice-Recognition-Discord-Bot
- Existing project (full pipeline): https://github.com/Lotthar/voice-to-gpt
- Latency benchmark: https://modal.com/blog/low-latency-voice-bot
- Pipecat framework: https://github.com/pipecat-ai/pipecat

---

*Brief compiled: 2026-03-18 | Ready for build*
