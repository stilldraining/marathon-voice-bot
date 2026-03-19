# Phase 5 — Deploy, Track & Refresh: Implementation Summary

**Completed:** 2026-03-19
**Goal:** Deploy to Railway, add usage tracking, and on-demand knowledge refresh.

---

## What Was Built

### 1. Railway Deployment Config (`railway.json`)

Config-as-code for Railway deployment:
- Uses the existing `Dockerfile` (multi-stage Node.js build)
- Restart policy: `ALWAYS` with max 5 retries
- To deploy: link the repo in Railway dashboard, set env vars, deploy

### 2. Usage Tracking (`src/utils/usage.ts`, `src/pipeline/orchestrator.ts`)

Per-query logging that captures:

| Field | Description |
|-------|-------------|
| `userId` | Discord user ID |
| `userTranscript` | What the user said |
| `botTranscript` | What Relay said back |
| `toolCalls` | Which tools were invoked (search_game_knowledge, search_live_info, end_conversation) |
| `tokensUsed` | Total tokens for the response |
| `e2eMs` | End-to-end latency for the turn |
| `rateLimited` | Whether the turn hit a rate limit |
| `interrupted` | Whether the user interrupted mid-response |

Last 500 queries stored in memory. Each query logs a structured line:
```
[usage] user=123 tokens=14278 e2e=1523ms tools=[search_game_knowledge]
```

`/status` now shows a usage summary section: total queries, total tokens, avg tokens/query, tool call breakdown, rate-limited count, unique users.

### 3. `/scrape` Command (`src/bot/commands.ts`, `src/bot/client.ts`)

New slash command that triggers an incremental knowledge base refresh directly from Discord. Runs `scrapeAndEmbed({ incremental: true })` and reports success/failure back to the user. No need to SSH into the server or run CLI scripts.

---

## Files Changed

| File | Changes |
|------|---------|
| `railway.json` | New — Railway deployment config |
| `src/utils/usage.ts` | New — query recording, usage summary, recent queries |
| `src/pipeline/orchestrator.ts` | Turn-level tracking (tool calls, rate limits, interruptions, e2e timing), `emitUsageRecord()` on response complete and interruption |
| `src/bot/commands.ts` | Added `/scrape` registration |
| `src/bot/client.ts` | `/scrape` handler, usage stats in `/status` |
| `docs/specs/SPEC.md` | Phase 5 section, LOG_LEVEL env var |

---

## Remaining User Actions

| Action | Description |
|--------|-------------|
| **Deploy to Railway** | Link the GitHub repo in Railway, set all env vars from `.env`, deploy |
| **Train Linux `.ppn`** | For Docker/Railway: train a Linux wake word at [Picovoice Console](https://console.picovoice.ai/) |
| **Upgrade OpenAI tier** | Spend $50 on the platform to move from Tier 1 (40k TPM) to Tier 2 (450k TPM) |

---

## Project Status

All phases complete:

| Phase | Status |
|-------|--------|
| Phase 1 — Audio Pipeline | Complete |
| Phase 2 — Voice Loop | Complete |
| Phase 3 — Knowledge Layer | Complete |
| Phase 4 — Polish & Deploy | Complete |
| Phase 5 — Deploy, Track & Refresh | Complete (pending user deployment) |

The bot is feature-complete for its current scope. Future work (from the original brief) includes: multiple voice options, other game knowledge bases, multi-server scaling, dashboard, and monetization.
