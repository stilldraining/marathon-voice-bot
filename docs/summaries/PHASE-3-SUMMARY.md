# Phase 3 — Knowledge Layer: Implementation Summary

**Completed:** 2026-03-18
**Goal:** Bot answers from a live, searchable knowledge base using function calling, instead of relying on a static system prompt.

---

## Architecture

The knowledge layer has three components:

1. **Scraper** — Pulls content from Marathon wikis, strips wiki markup, chunks by section, embeds with OpenAI, and stores in Supabase pgvector.
2. **Retriever** — Handles `search_game_knowledge` function calls by querying pgvector and returning relevant chunks.
3. **Function calling** — The Realtime API session has tools registered with `tool_choice: "auto"`. The model calls the tool when it needs game facts, and the orchestrator routes the call to the retriever.

```
Offline (scraper — npm run scrape):
  MediaWiki API (allpages) → page titles
    → wtf.fetch(title, { domain }) → structured document
    → doc.sections() → section-level text
    → stripWikiMarkup() → clean plaintext
    → filter stubs (<100 chars) and skip gallery/cinematic/gameplay sections
    → chunk (~500 tokens, ~50 token overlap)
    → OpenAI text-embedding-3-small → vector (1536 dims)
    → Supabase pgvector upsert (with revision_id)

Online (per question — function calling):
  User asks question → Realtime API processes audio
    → Model calls search_game_knowledge({ query: "..." })
    → Orchestrator routes to retriever
    → Retriever embeds query → match_wiki_chunks RPC (top-5, threshold 0.5)
    → Returns formatted chunks as tool result
    → Model speaks grounded answer
```

---

## Files Implemented

### `src/knowledge/scraper.ts` — Wiki Scraper + Embedding Pipeline (new)

Scrapes Marathon wikis, chunks content by section, embeds with OpenAI, and upserts to Supabase.

- **Page enumeration** — `action=query&list=allpages` with `apcontinue` pagination. Walks all pages on the wiki (361 pages on marathonthegame.fandom.com).
- **Content fetching** — `wtf.fetch(title, { domain })` handles the MediaWiki API call and returns a parsed document with structured sections, infoboxes, and clean text.
- **Wiki markup stripping** — `stripWikiMarkup()` removes HTML tags, `[[File:...]]` references, `{{templates}}`, `<youtube>` embeds, table markup, navigation text ("Full page of X can be found here", "[ Back to top ]"), and collapses blank lines.
- **Section filtering** — Skips sections matching `references|external links|see also|notes|sources|gallery|images|cinematic|gameplay` (these contain no useful text after template expansion).
- **Content threshold** — Chunks under 100 characters are discarded. This filters out stub sections that are just navigation or template artifacts.
- **Chunking** — Iterates `doc.sections()`, extracts clean text via `section.text()`. Sections under ~500 tokens are kept as-is. Larger sections are split at paragraph boundaries with ~50 token overlap. Each chunk is prefixed with `"Page Title — Section Name"` for context.
- **Metadata tagging** — Each chunk is tagged with `source`, `title`, `section`, `url`, `revision_id`, `type` (weapon/runner/map/mechanic/quest/lore/faction/general), and `stability` (stable/dynamic). Type and stability are inferred from page title and categories.
- **Embedding** — Batches of 50 chunks sent to OpenAI `text-embedding-3-small` (1536 dimensions).
- **Upsert** — Checks content hash to avoid duplicate inserts. Deletes old chunks for a source+title+section before inserting updated ones.
- **Incremental updates** — Stores `revision_id` per page. On subsequent runs, compares current revision against stored revision and skips unchanged pages.
- **Rate limiting** — 200ms pause every 10 pages to avoid hammering the wiki API.

**Reference:** Scraping patterns adapted from [SillyTavern-Fandom-Scraper](https://github.com/SillyTavern/SillyTavern-Fandom-Scraper).

### Curated chunk insertion (one-off)

A temporary script was used to insert hand-written, high-quality knowledge chunks for topics where wiki parsing can't extract structured content properly (e.g. pages using heavy template/tabber formatting). Curated chunks use `source: 'curated'` in metadata to distinguish them from scraped content.

### `scripts/scrape.ts` — CLI Entry Point (new)

Standalone script invokable via `npm run scrape`. Loads `.env`, validates required keys, and calls `scrapeAndEmbed()`. Supports `--limit N` flag for testing with fewer pages.

### `src/knowledge/retriever.ts` — RAG Retrieval (new)

Handles `search_game_knowledge` function calls by querying Supabase pgvector.

- **`retrieveContext(query, config)`** — Embeds the query string with `text-embedding-3-small`, calls the `match_wiki_chunks` Supabase RPC function (top-5, similarity threshold 0.5), returns matching chunks with similarity scores and metadata.
- **`formatResultsForModel(results)`** — Formats the retrieved chunks as numbered entries with similarity percentages, ready to be returned as a tool result to the Realtime API.
- Logs match count and top similarity score for debugging.

### `supabase-setup.sql` — Database Schema (new)

SQL to run in the Supabase SQL editor:
- `wiki_chunks` table with `content`, `embedding vector(1536)`, `metadata jsonb`
- HNSW index on the embedding column (better recall than IVFFlat, no training step)
- `match_wiki_chunks` RPC function for cosine similarity search

### `src/pipeline/realtime.ts` — Updated

- New `RealtimeTool` and `FunctionCallEvent` interfaces.
- `configureSession()` now registers function tools on the session with `tool_choice: "auto"`.
- System prompt updated to instruct the model to **always use `search_game_knowledge` before answering specific game questions** — the original prompt told the model to say "I'm not sure" which prevented tool usage.
- New `sendToolResult(callId, result)` method — sends a `conversation.item.create` event with `type: 'function_call_output'` and triggers a new `response.create`.
- Handles `response.function_call_arguments.done` events — emits `function_call` event with `callId`, `name`, and `arguments`.
- `response.done` handler checks if the response contains function calls — if so, it waits for tool results instead of emitting `done`.
- `session.updated` event now logs registered tools and tool_choice for debugging.

### `src/pipeline/orchestrator.ts` — Updated

- Imports retriever module.
- `getTools(config)` function returns the `search_game_knowledge` tool definition if Supabase is configured, empty array otherwise.
- Tools are passed to `RealtimeConfig` when creating a session in `handleSpeechEnd()`.
- Listens for `function_call` events on the session.
- `handleFunctionCall(call)` method routes calls by name:
  - `search_game_knowledge` → parses query from arguments → calls `retrieveContext()` → formats results → sends back via `sendToolResult()`.
  - Unknown functions → returns error string.

---

## Dependencies Added

| Package | Purpose |
|---------|---------|
| `wtf_wikipedia` | MediaWiki content fetching and parsing |
| `@supabase/supabase-js` | Supabase client for pgvector queries |

---

## Supabase Schema

```sql
CREATE TABLE wiki_chunks (
  id          bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  content     text NOT NULL,
  embedding   vector(1536),
  metadata    jsonb NOT NULL DEFAULT '{}',
  created_at  timestamptz DEFAULT now()
);

CREATE INDEX ON wiki_chunks USING hnsw (embedding vector_cosine_ops);
```

**Metadata fields:**
- `source` — `'fandom'` | `'marathonwiki'` | `'curated'`
- `title` — Original page title
- `section` — Section heading within the page
- `url` — Full URL to the wiki page
- `revision_id` — MediaWiki revision ID (for incremental updates)
- `type` — `'weapon'` | `'runner'` | `'map'` | `'mechanic'` | `'quest'` | `'lore'` | `'faction'` | `'general'`
- `stability` — `'stable'` | `'dynamic'`
- `content_hash` — Hash of chunk content (deduplication)

---

## End-to-End Data Flow

```
User speaks "Porcupine, what shells are in Marathon?"
    │
    ▼
Porcupine detects wake word
Orchestrator: idle → activated
Confirmation tone plays, audio buffering begins
    │
    ▼
User speaks question, chunks buffered locally
Discord silence detection (1500ms timer)
    │
    ▼
Orchestrator.handleSpeechEnd()
Connect to Realtime API (with search_game_knowledge tool registered)
Send buffered audio → commit → response.create
    │
    ▼
Realtime API processes audio, transcribes question
Model decides it needs game knowledge
    │
    ▼
Model calls search_game_knowledge({ query: "shells in Marathon" })
    │
    ▼
Orchestrator receives function_call event
    → retriever.retrieveContext("shells in Marathon")
    → embed query → match_wiki_chunks RPC → top-5 chunks
    → formatResultsForModel() → tool result string
    │
    ▼
session.sendToolResult(callId, formattedChunks)
    → conversation.item.create (function_call_output)
    → response.create (model generates grounded answer)
    │
    ▼
Model speaks answer using retrieved wiki content
Audio streams via PassThrough → AudioPlayer → Discord
    │
    ▼
Response complete → cooldown → idle
```

---

## Environment Variables Required

| Variable | Where to get it |
|----------|----------------|
| `SUPABASE_URL` | [Supabase Dashboard](https://supabase.com) → Settings → API → Project URL |
| `SUPABASE_SECRET_KEY` | Supabase Dashboard → Settings → API Keys → Secret key (`sb_secret_...`) |

All Phase 1 and 2 variables are still required. Supabase variables are optional — if not set, the bot works without RAG (static system prompt only).

---

## Setup Steps

1. Create a Supabase project at [supabase.com](https://supabase.com) (free tier)
2. Add Supabase MCP to `.cursor/mcp.json` (see below) or run `supabase-setup.sql` manually
3. Copy Project URL and secret key to `.env`
4. Grant table permissions: `GRANT ALL ON TABLE wiki_chunks TO service_role;`
5. Run `npm run scrape` to populate the knowledge base
6. Restart the bot — `search_game_knowledge` tool will be registered

**Supabase MCP config** (`.cursor/mcp.json`):
```json
{
  "mcpServers": {
    "supabase": {
      "type": "http",
      "url": "https://mcp.supabase.com/mcp?project_ref=<your-project-ref>"
    }
  }
}
```

---

## Acceptance Criteria Status

- [x] `npm run scrape` populates Supabase with wiki chunks and embeddings (HNSW index) — **166 chunks from 361 wiki pages**
- [x] Asking a Marathon question triggers `search_game_knowledge` function call — **confirmed in logs**
- [x] Retriever returns relevant chunks and model speaks grounded answers — **working**
- [ ] Answers are grounded in wiki content (not hallucinated) — *partially — depends on chunk quality for the topic*
- [ ] Stable questions answered confidently — *testing in progress*
- [ ] Dynamic questions trigger hedged responses — *not yet tested*
- [x] Incremental scrape via `revision_id` only re-processes changed pages — **confirmed: re-runs skip unchanged pages**
- [x] Supabase table has correct schema with metadata and HNSW vector index — **applied via MCP migrations**

---

## Lessons Learned

1. **`tool_choice: "auto"` must be explicit.** Without it, the Realtime API model skipped function calls entirely and responded from its own knowledge — even when the system prompt said to use tools.

2. **System prompt wording matters for tool usage.** The original prompt said "If you don't know, say you're not sure" — the model obeyed this instead of calling the tool. Changed to "ALWAYS use search_game_knowledge before answering specific game questions."

3. **Fandom wiki templates produce garbage text.** `wtf_wikipedia` extracts section text, but Fandom pages rely heavily on templates, tabbers, and transclusion. Initial scrape produced 851 chunks — 78% were under 150 chars of navigation stubs like "Full page of X can be found here." The fix was `stripWikiMarkup()` plus a 100-char minimum threshold, bringing it to 166 quality chunks.

4. **Table permissions aren't automatic.** Supabase tables created via MCP migrations don't automatically grant `INSERT`/`SELECT`/`UPDATE`/`DELETE` to the `service_role` role. Had to add explicit `GRANT ALL ON TABLE wiki_chunks TO service_role`.

5. **Curated chunks fill parser gaps.** Some pages (like the Shells overview) use complex tabber layouts that no parser can extract well. A hand-written curated chunk with `source: 'curated'` is a practical fallback.

6. **Supabase MCP eliminates manual SQL steps.** Setting up `.cursor/mcp.json` with the hosted Supabase MCP server gives the agent direct access to `apply_migration` and `execute_sql` — no need for the user to copy-paste SQL into the dashboard.

---

## Scrape Statistics

| Metric | Value |
|--------|-------|
| Total wiki pages | 361 |
| Chunks produced | 165 (+ 1 curated) |
| Chunk types | general (78), weapon (35), runner (17), lore (16), map (11), quest (6), mechanic (2) |
| Average chunk length | 335 chars |
| Min chunk length | 126 chars |
| Embedding model | text-embedding-3-small (1536 dims) |
| Scrape time | ~5 minutes |
| Embedding time | ~20 seconds |
| Upsert time | ~40 seconds |

---

## Graceful Degradation

If `SUPABASE_URL` or `SUPABASE_SECRET_KEY` are not set:
- No function tools are registered on the Realtime API session
- The bot answers from the static system prompt only (same as Phase 2)
- No errors thrown — the knowledge layer is entirely opt-in

---

## What's Deferred to Phase 4

- `search_live_info` tool (web search for meta/patch questions)
- Scheduled scraper refresh (daily cron)
- Latency optimisation (pre-connect WebSocket, reduce silence timeout)
- `/status` command with knowledge base stats
- Structured JSON logging for retrieval performance
