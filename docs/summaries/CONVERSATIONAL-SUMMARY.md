# Conversational Rearchitecture & Knowledge Pipeline v2: Summary

**Completed:** 2026-03-19
**Scope:** Post-Phase 3 work — rearchitected the voice pipeline for natural conversation, rewrote the knowledge layer, and hardened interrupt handling.

---

## What Changed

After Phase 3 (Knowledge Layer) was complete, two major pieces of work were done:

1. **Conversational rearchitecture** — replaced the single-turn batch audio approach with persistent streaming sessions, enabling follow-ups, barge-in, and dismissal.
2. **Knowledge Pipeline v2** — replaced the basic RAG with a three-tier knowledge architecture (fat system prompt + hybrid search + live web search) for natural, instant answers.

---

## 1. Conversational Rearchitecture

### Problem

The Phase 2 architecture was single-turn: wake word → buffer audio → batch send → response → session closed. Users couldn't ask follow-up questions without saying the wake word again, couldn't interrupt the bot mid-response, and couldn't dismiss it.

### Solution

Rearchitected to persistent streaming sessions with `server_vad`:

| Before (Phase 2) | After (Conversational) |
|---|---|
| States: idle → activated → speaking → cooldown | States: idle → connecting → active → speaking |
| Audio buffered locally, batch sent after silence | Audio streams continuously to API |
| `turn_detection: null` (client-side silence detection) | `server_vad` with `create_response: true`, `interrupt_response: true` |
| WebSocket opened per-question, closed after response | WebSocket opened on wake word, stays alive for follow-ups |
| No barge-in support | Local energy-based barge-in + server-side auto-cancel |
| No follow-ups | Multi-turn within same session (8s idle timeout) |
| No dismissal | `end_conversation` tool — "shut up" / "stop talking" closes session |

### Key Technical Challenges Solved

**1. Silence Padding (critical fix)**

Discord only sends Opus packets when the user is speaking. When they stop, no audio reaches the API. The server VAD needs continuous audio (including silence) to detect `speech_stopped`. Without silence padding, sessions hung indefinitely or ghost speech detections cancelled responses.

Fix: An interval sends zero-filled 10ms PCM frames every 20ms when no real audio has arrived for 80ms.

**2. Energy-Based Barge-in**

Multiple approaches were tried:
- Discord's `speaking:start` event — too indiscriminate (triggered on coughs, echo)
- Explicit `response.cancel` on detection — caused false positive cancellations
- `semantic_vad` with `interrupt_response: true` — buggy, unreliable

Final approach: local RMS energy threshold (≥ 600) on a single audio chunk stops the AudioPlayer immediately. The server VAD handles the API-side cancellation separately. This gives instant local feedback while letting the API's more sophisticated VAD make the final decision.

**3. Server VAD Tuning**

- `silence_duration_ms: 400` — default 200ms was too aggressive, causing the bot to jump in during natural pauses
- `threshold: 0.5` — filters noise and residual FFmpeg buffer flushes that were triggering ghost speech detections

**4. Response Status Check**

When the server VAD interrupts a response, the API sends `response.done` with `status: cancelled`. Previously this emitted a spurious `'done'` event, causing triple handler invocations per interrupt. Fixed to only emit `'done'` for completed responses.

### Files Changed

| File | Change |
|------|--------|
| `src/pipeline/orchestrator.ts` | Complete rewrite — new state machine, silence padding, energy-based barge-in, idle timer, `end_conversation` handler |
| `src/pipeline/realtime.ts` | Rearchitected — persistent sessions, `server_vad` config, interruption event handling, response status check |
| `src/bot/voice.ts` | Removed silence timers and `speaking:end` listener, simplified to continuous audio forwarding |
| `src/utils/config.ts` | Added `idle.timeoutMs` (from `IDLE_TIMEOUT_MS` env var) |

---

## 2. Knowledge Pipeline v2

### Problem

The Phase 3 knowledge layer worked but felt like a search engine with a voice — every question triggered a function call, adding 1-2s latency. The bot should feel like a knowledgeable friend who just *knows* most things.

### Solution: Three-Tier Knowledge Architecture

| Tier | Source | Latency | When Used |
|------|--------|---------|-----------|
| Fat system prompt | Auto-generated from knowledge base (~4000 tokens) | Instant | Common knowledge — shells, factions, core mechanics |
| RAG (function call) | Supabase pgvector + FTS hybrid search | ~1-2s | Specific details — exact stats, quest walkthroughs, farming locations |
| Live web search | Tavily API | ~2-3s | Dynamic/meta — patch notes, tier lists, "is X still broken?" |

### Files Implemented

| File | Purpose |
|------|---------|
| `src/knowledge/scraper.ts` | Rewritten — `action=parse` + Cheerio (replaced `wtf_wikipedia`). Structured infobox extraction, robust section parsing. |
| `src/knowledge/retriever.ts` | Rewritten — hybrid search using `hybrid_search` Supabase RPC (pgvector cosine + FTS with RRF fusion). Query-type detection for pre-filtering. |
| `src/knowledge/live-search.ts` | New — Tavily API integration for `search_live_info` tool. |
| `src/knowledge/system-prompt-loader.ts` | New — loads auto-generated prompt from `system-prompt.ts` or falls back to hardcoded prompt. |
| `scripts/generate-prompt.ts` | New — queries all knowledge base chunks, ranks by importance, truncates to ~4000 tokens, writes `system-prompt.ts`. |

### Prompt Tuning

The system prompt rules were refined over multiple iterations:

- **Tiered response style:** "Which abilities?" → list names only. "Tell me about abilities" → brief explanation. "Tell me about X" → one-line summary + offer to elaborate.
- **Tool-calling accuracy:** "If you can't give a precise, specific answer, call `search_game_knowledge` immediately. Never hedge or guess — search and answer with the real data."
- **Dismissal instruction:** "If the user dismisses you, call `end_conversation` immediately."
- **Filler allowed:** Brief filler like "let me check" before a search is acceptable for longer pauses.

---

## Environment Variables Added

| Variable | Purpose |
|----------|---------|
| `TAVILY_API_KEY` | Tavily API key for live web search (optional) |
| `IDLE_TIMEOUT_MS` | Session idle timeout in ms (default: 3000) |

---

## Current State

- **Phase 1** (Audio Pipeline) — complete
- **Phase 2** (Voice Loop) — complete, rearchitected for conversation
- **Phase 3** (Knowledge Layer) — complete, upgraded to v2
- **Phase 4** (Polish & Deploy) — next

The bot now supports natural multi-turn voice conversation: "Hey Relay" → question → instant or tool-assisted answer → follow-up questions → barge-in to interrupt → "shut up" to dismiss.
