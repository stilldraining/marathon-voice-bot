---
name: Corrections and search-first
overview: Fix hallucination on core game facts by forcing tool calls for shell/weapon/mechanic questions, and add a data-verified corrections system so Relay learns from its own KB-backed corrections across sessions.
todos:
  - id: search-first
    content: Add mandatory search rules to system prompt for shell/weapon/quest/map questions — force tool call before answering
    status: completed
  - id: corrections-table
    content: Create Supabase corrections table (wrong_claim, verified_answer, source_query, created_at)
    status: completed
  - id: save-correction-tool
    content: Add save_correction tool that only fires when Relay's search result contradicts what it originally said
    status: completed
  - id: inject-corrections
    content: Inject recent corrections as context alongside search_game_knowledge results
    status: completed
  - id: prompt-update
    content: Update system prompt with self-correction flow and mandatory search categories
    status: completed
isProject: false
---

# Corrections System & Search-First Enforcement

## Problem 1: Hallucination on core facts

Relay said Assassin has a "blink teleport" — the KB has the correct data (Smoke Screen, Active Camo, Shadow Dive) but the model answered from training data instead of searching. The system prompt says "NEVER guess" but the model doesn't always comply for topics it feels confident about.

### Fix: Force tool calls for specific question categories

Add a stronger instruction in the system prompt that explicitly lists question categories that **must** trigger a `search_game_knowledge` call before answering:

```
# Mandatory Search
ALWAYS call search_game_knowledge before answering questions about:
- Shell abilities, stats, or cores
- Weapon stats, mods, or damage numbers
- Quest steps or contract details
- Specific map locations or spawn points
- Faction upgrades or rewards
Do NOT answer these from memory. Search first, then answer from the results.
```

Files: `scripts/generate-prompt.ts`, `src/knowledge/system-prompt-loader.ts`

## Problem 2: No learning from self-corrections

When a user challenges Relay, Relay searches the KB and finds the correct answer — but that verified correction dies with the session.

### Fix: Data-verified corrections table in Supabase

**Key principle:** Relay does NOT trust user corrections blindly. Users can be wrong too. The correction flow is:

1. Relay says something (possibly wrong)
2. User challenges it ("are you sure?", "go check that", "that's not right")
3. Relay calls `search_game_knowledge` to verify
4. If the KB result contradicts what Relay originally said, Relay calls `save_correction` with:
  - `wrong_claim`: what Relay originally said
  - `verified_answer`: what the KB actually says
  - `source_query`: the search query used to verify
5. The correction is stored in Supabase and injected into future sessions

**Only KB-verified corrections are saved.** If a user says "you're wrong" but the KB agrees with Relay, no correction is stored.

Implementation:

- Create a `corrections` table: `id`, `wrong_claim`, `verified_answer`, `source_query`, `created_at`
- Add `save_correction` tool to orchestrator — model calls it after searching and finding a discrepancy
- On `search_game_knowledge` calls, also query the corrections table for relevant entries and append them to results
- System prompt instructs: "When a user challenges your answer, search the KB. If your original answer was wrong according to the KB, call save_correction. If the KB confirms you were right, tell the user."

Files: Supabase migration, `src/pipeline/orchestrator.ts` (new tool + handler), `src/knowledge/retriever.ts` (inject corrections), `scripts/generate-prompt.ts` (prompt update)