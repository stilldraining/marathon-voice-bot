# Conciseness & Q&A Pipeline — Summary

**Date:** 2026-03-19
**Branch:** dev

---

## What Changed

Two changes to make Relay give shorter, more direct answers instead of verbose, assistant-style responses.

### 1. System Prompt Rewrite

The system prompt was rewritten using documented OpenAI Realtime API prompting techniques and voice UI best practices.

**Before:** "You are Relay, a voice assistant for the game Marathon. You are a knowledgeable teammate who speaks naturally, like a friend in a voice channel."

**After:** "You are Relay, a real-time game lookup tool for Marathon (Bungie, 2026). You return specific facts to players while they are in-game. You do not explain, elaborate, or offer opinions unless directly asked."

Key structural changes:
- **Role reframe** — "lookup tool" instead of "voice assistant." A tool returns data; an assistant explains and helps. This changes what the model thinks success looks like.
- **`## Length` section** — Explicit per-question-type sentence limits: one sentence for facts, item names only for lists, two sentences max for explanations.
- **`## Tone` section** — "Direct, calm, confident. Never fawning." Directly addresses the "Great question!" problem.
- **CAPS emphasis** on key rules — `NEVER start with preamble`, `NEVER offer to elaborate`, `ALWAYS give specific names`. OpenAI docs confirm capitalised rules improve instruction following.
- **Expanded good/bad examples** — Three bad examples now, covering the preamble pattern, the vague-description pattern, and the opinion+elaboration pattern.
- **Tool preamble** — "Checking that." or "One sec." before tool calls, so the user hears something during the RAG lookup delay instead of silence.
- **RAG context instructions** — Dedicated section telling the model to extract only the specific facts from knowledge base results, not summarise the whole chunk.
- **`max_response_output_tokens: 200`** — Hard cap on response length as a safety net (not the primary brevity mechanism). 200 tokens ≈ 45-60 seconds of speech.

Files changed:
- `scripts/generate-prompt.ts` — prompt template
- `src/knowledge/system-prompt-loader.ts` — fallback prompt
- `src/pipeline/realtime.ts` — added `max_response_output_tokens: 200`
- `src/knowledge/retriever.ts` — top-K reduced from 5 to 3

### 2. Q&A Chunk Pipeline

The RAG knowledge base now stores chunks in Q&A format instead of raw wiki prose.

**Before (prose):**
> "Salvage is a key resource in Marathon that can be found throughout the various zones of each map. Players looking to farm salvage should focus on areas with high industrial density..."

**After (Q&A):**
> Q: Where does salvage spawn on Perimeter?
> A: Greenhouse zone, Cargo Bay, and Reactor warehouses.

**Why this matters:** When the model retrieves a prose chunk, it paraphrases it in the same verbose style. When it retrieves a Q&A pair, it mirrors the short answer format. The content format directly shapes the response format.

**How it works:** A new `convertChunksToQA()` function in `src/knowledge/shared.ts` sends each chunk through GPT-4o-mini at scrape time with a prompt that extracts 1-5 Q&A pairs per chunk. The Q&A content replaces the raw prose before embedding. Cost is trivial at wiki scale.

Files changed:
- `src/knowledge/shared.ts` — added `convertChunksToQA()` function
- `src/knowledge/scraper.ts` — wiki scraper calls Q&A conversion before embedding
- `src/knowledge/reddit-scraper.ts` — Reddit scraper calls Q&A conversion
- `src/knowledge/rps-scraper.ts` — RPS scraper calls Q&A conversion
- `src/knowledge/guide-scraper.ts` — guide scraper calls Q&A conversion

### Knowledge Base Rebuild

All existing chunks were cleared and re-scraped with the new Q&A pipeline:
- **Fandom wiki:** 350 chunks
- **Reddit:** 105 chunks
- **Rock Paper Shotgun:** 97 chunks
- **Total:** 552 Q&A-formatted chunks embedded and stored

System prompt regenerated with the new template (151 knowledge entries across 8 categories, ~11k tokens).

---

## What to Watch For

- **Mid-sentence cutoffs** — If the 200-token cap triggers during complex answers, increase to 250. The prompt should handle brevity, the cap is a safety net.
- **Too terse** — If Relay starts feeling robotic or unhelpfully short, the `## Length` rules can be loosened (e.g. "two to three sentences" for explanations).
- **Q&A quality** — Some chunks may produce thin Q&A pairs from short source content. If answers feel incomplete, check the underlying chunk in Supabase.
