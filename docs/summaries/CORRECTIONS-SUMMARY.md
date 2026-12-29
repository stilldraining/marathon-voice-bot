# Corrections System & Source Trust — Summary

## What Changed

### 1. Source Trust (replaces Mandatory Search)

The system prompt now explicitly ranks information sources by trust level:

1. **System prompt** — trusted, answer directly from it
2. **Knowledge base** (`search_game_knowledge`) — trusted, search when the system prompt doesn't cover the topic or you're unsure
3. **Live web** (`search_live_info`) — trusted, for dynamic/changing information
4. **OpenAI training data** — **not trusted** for Marathon, never use it

This replaced an earlier "Mandatory Search" approach that forced a tool call on every factual question. That added unnecessary latency when the answer was already in the system prompt. The new approach lets Relay answer instantly from the system prompt when the data is there, and search only when needed.

**Files:** `scripts/generate-prompt.ts`, `src/knowledge/system-prompt-loader.ts`

### 2. Self-Correction Flow

When a user challenges Relay's answer ("are you sure?", "that's not right", "go check that"):

1. Relay searches the knowledge base to verify
2. If the KB contradicts what Relay originally said → calls `save_correction` to persist the correction, then gives the corrected answer
3. If the KB confirms Relay was right → tells the user the original answer was correct

Key principle: Relay does **not** trust user corrections blindly. Users can be wrong too. Only KB-verified corrections are saved.

**Files:** `scripts/generate-prompt.ts`, `src/knowledge/system-prompt-loader.ts`

### 3. Corrections Table (Supabase)

New `corrections` table stores verified corrections persistently:

| Column | Type | Description |
|---|---|---|
| `id` | `BIGSERIAL` | Primary key |
| `wrong_claim` | `TEXT` | What Relay originally said (incorrectly) |
| `verified_answer` | `TEXT` | The correct answer from the KB |
| `source_query` | `TEXT` | The search query used to verify |
| `created_at` | `TIMESTAMPTZ` | When the correction was saved |

RLS restricted to service role. Indexed on `created_at DESC` for fast retrieval.

### 4. `save_correction` Tool

New tool registered in the orchestrator alongside `search_game_knowledge`, `search_live_info`, and `end_conversation`. The model calls it after searching the KB and finding a discrepancy with its previous answer. Inserts the correction into Supabase.

**File:** `src/pipeline/orchestrator.ts`

### 5. Corrections Injection at Search Time

When `search_game_knowledge` runs, the retriever now queries the `corrections` table in parallel with the hybrid vector search. Matching corrections are prepended to the results with a priority flag:

```
⚠ CORRECTION: Previously said "X" — verified answer: "Y"
```

The system prompt instructs the model that corrections take priority over other data.

**File:** `src/knowledge/retriever.ts`

## Verified Working

Tested live — Relay incorrectly stated the Assassin shell had a "high-speed dash." When challenged, Relay searched the KB, found the correct abilities (invisibility + smoke), called `save_correction`, and persisted the correction. Log output confirmed:

```
[orchestrator] Saving correction: "The Assassin shell has a high-speed dash..." → "The Assassin shell has invisibility and smoke abilities..."
[orchestrator] Correction saved successfully
```

## Known Limitations

- The model can still occasionally answer from training data for topics it feels confident about, despite the source trust instruction. The corrections system acts as a safety net for these cases.
- Corrections are matched via text search on `wrong_claim`, which may not catch all related queries. Semantic matching would be more robust but adds latency.
- Rate limiting (Tier 1, 40k TPM) remains the primary UX bottleneck — correction flows involve multiple tool calls that compound token usage.
