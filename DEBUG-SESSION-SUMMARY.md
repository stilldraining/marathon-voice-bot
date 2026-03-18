# Debug Session Summary — Deepgram STT Connection

**Date:** 2026-03-18

---

## Starting Symptom

After triggering the wake word, the bot crashed with:

```
[stt] Deepgram error: Unexpected server response: 400
Uncaught exception: Error: Unexpected server response: 400
    at V1Socket.handleError (...)
```

The process died on every wake word detection.

---

## Root Causes Identified

### 1. `keywords` array JSON-stringified (caused the 400)

**File:** `src/pipeline/stt.ts`

The `@deepgram/sdk` v5 `client.listen.v1.connect()` calls `JSON.stringify()` on non-string parameters before adding them to the WebSocket URL query string. Passing `keywords: MARATHON_KEYWORDS` (an array) produced the literal string `keywords=["Marathon:2","extraction:1.5",...]` as a single query parameter. Deepgram expects repeated params (`keywords=Marathon:2&keywords=extraction:1.5&...`) and rejected the request with HTTP 400.

### 2. Uncaught exception from `waitForOpen()` (caused the crash)

**File:** `src/pipeline/stt.ts`

`socket.waitForOpen()` rejects when the connection fails. Nothing was catching this rejection, so it propagated as an uncaught exception and killed the Node process.

### 3. `EventEmitter.emit('error')` with zero listeners (caused the hang)

**Files:** `src/pipeline/stt.ts`, `src/pipeline/orchestrator.ts`

After fixing issues 1 and 2, the bot no longer crashed but hung silently in `activated` state — no STT logs appeared at all.

The `ReconnectingWebSocket` fires error listeners via a `forEach` loop. The first listener (`V1Socket.handleError`) called `this.emit('error', err)` on the `SpeechToText` EventEmitter. But the orchestrator registered its `stt.once('error', ...)` listener **after** `await startSession()` — so there were zero error listeners at that point. Node's `EventEmitter.emit('error')` with zero listeners **throws by design**. That throw killed the `forEach` mid-iteration, preventing the `waitForOpen()` rejection listener from ever executing. The promise hung forever.

### 4. Unhandled promise rejection hid the error (caused silent failure)

**File:** `src/bot/voice.ts`

`orchestrator.handleWakeDetection(userId)` returns a `Promise` but was never awaited or `.catch()`-ed. Any error from `activate()` → `startSession()` was silently swallowed as an unhandled promise rejection — no logs, no recovery.

---

## Changes Made

### `src/pipeline/stt.ts`

1. **Moved `keywords` to `queryParams`** — bypasses the SDK's `JSON.stringify()` and feeds directly into the URL builder with `arrayFormat: "repeat"`, producing correct repeated query params.

2. **Removed `socket.connect()` call** — the SDK's `ReconnectingWebSocket` auto-connects during construction. Calling `connect()` explicitly double-registered all event listeners.

3. **Added `reconnectAttempts: 0`** — the SDK defaults to 30 retries. For a transient STT session, retrying doesn't make sense and would hammer Deepgram with the same failing request.

4. **Wrapped `waitForOpen()` in try/catch** — errors are now emitted through the normal event system instead of crashing the process.

5. **Guarded `this.emit('error')` with `listenerCount` check** — prevents the Node.js EventEmitter throw when no error listeners are registered.

6. **Added diagnostic log lines** — "Starting Deepgram session...", "Socket created, waiting for open...", "Session ready, accepting audio" to trace connection progress.

### `src/pipeline/orchestrator.ts`

7. **Moved STT event listener registration before `startSession()`** — `stt.once('transcript')` and `stt.once('error')` are now registered before the Deepgram connection is opened, so they're in place if errors fire during the handshake.

8. **Added `stt.removeAllListeners()` in the catch block** — cleans up the pre-registered listeners if `startSession()` throws.

### `src/bot/voice.ts`

9. **Added `.catch()` to `handleWakeDetection()` call** — errors from the async wake handler now log instead of becoming silent unhandled rejections.

---

## Current Status

The 400 error, the crash, and the silent hang are all fixed. However, the Deepgram WebSocket connection may still be failing to open (the last test showed no wake detection logs at all, which may be unrelated — possibly the user hadn't joined the voice channel, or `tsx watch` hadn't reloaded).

**What to verify on next test:**
- Wake word detection still triggers (look for `[wake] Detection!`)
- STT logs progress past `"Socket created, waiting for open..."` to either `"Session ready, accepting audio"` or `"Deepgram connection failed: ..."`
- If connection fails, check that `DEEPGRAM_API_KEY` in `.env` is a valid key (config loads it as `process.env.DEEPGRAM_API_KEY ?? ''` — empty string would cause auth failure)
- The orchestrator returns to idle after any error (not stuck in `activated`)

---

## Diff Summary

```
src/pipeline/stt.ts      — keywords fix, error handling, reconnect guard, logging
src/pipeline/orchestrator.ts — listener registration ordering
src/bot/voice.ts          — unhandled rejection fix
```
