# Spec Addendum: Conversational Improvements

**Date:** 2026-03-18
**Status:** SUPERSEDED — see notes below
**Depends on:** Phase 2 complete (Realtime API working)

> **Superseded (2026-03-19):** This spec was written for the Phase 2 batch-audio architecture
> (single-turn Q&A with silence detection, Cooldown/FollowUp states). The codebase was
> rearchitected to use persistent streaming sessions with `server_vad` (later upgraded to
> `semantic_vad`), which natively handles follow-ups, interruptions, and barge-in within a
> single WebSocket session. The concepts below (FollowUp state, separate interruption handling,
> per-request WebSocket lifecycle) are no longer applicable. See `SPEC.md` for the current
> architecture.

These are three changes to make Relay feel conversational rather than prompt-driven. Implement in order.

---

## 1. Concise Answers (System Prompt Update)

### Problem
Relay gives too much detail upfront. Users are mid-game and want quick answers, not lectures. The current prompt says "1-3 sentences" but the model defaults to verbose.

### Change
Update the system prompt in `src/pipeline/realtime.ts` (the `instructions` field in `session.update`).

**Replace the current rules section with:**

```
Rules:
- Default to the shortest answer that's actually helpful — usually one sentence.
- If the user needs more detail, they'll ask. Don't front-load information.
- You're talking to someone mid-game who needs quick info, not an explanation.
- When a topic has depth (like explaining shells or factions for the first time), give a one-line summary and offer to elaborate: "Want me to go into more detail?"
- Only give longer answers (3-5 sentences) when the question genuinely requires it.
- Never use lists, bullet points, or structured formatting — this is spoken audio.
- If you don't know something, say so in one sentence. Don't hedge for three sentences.
```

**Example behavior after this change:**

| Question | Good answer | Bad answer |
|----------|-------------|------------|
| "Where do I find salvage metal on Perimeter?" | "Mostly in the industrial zones in the north-east — check the warehouses." | "Salvage metal is a material in Marathon that you can find in various locations. On the Perimeter map, the best places to look are..." |
| "Tell me about shells" | "Shells are the character bodies you pick before a run — each one has different abilities. Want me to run through them?" | "In Marathon, shells are one of the core gameplay mechanics. There are seven different shells to choose from, each with unique abilities. The first is..." |
| "What's the best shotgun?" | "WSTR with Stack Overflow mod — it's dominant this patch." | "There are several shotguns in Marathon, and the meta has been evolving since launch. Currently, the WSTR is considered the strongest option, particularly when combined with..." |

### Acceptance criteria
- [ ] Simple factual questions get one-sentence answers
- [ ] Complex topics get a short summary + "want more detail?" offer
- [ ] Answers feel like a teammate giving quick callouts, not a wiki reading

---

## 2. Follow-Up Window (State Machine Change)

### Problem
After Relay finishes answering, the user must say "Hey Relay" again to ask a follow-up. This breaks conversational flow. But we can't just listen to everyone — in a multi-user channel, Relay would pick up random chatter.

### Solution
Add a **FollowUp** state after Cooldown. For 8 seconds after Relay finishes speaking, listen to the *same user who triggered the interaction* without requiring the wake word. Anyone else still needs to say "Hey Relay."

### State machine change

**Current flow:**
```
Speaking → Cooldown (500ms) → Idle
```

**New flow:**
```
Speaking → Cooldown (500ms) → FollowUp (8s, triggering user only) → Idle
                                     │
                               [triggering user speaks]
                                     │
                                     ▼
                               Activated (no wake word needed)
```

### New state: FollowUp

| Property | Value |
|----------|-------|
| Duration | 8 seconds (configurable via `FOLLOWUP_WINDOW_MS` env var, default 8000) |
| Listens to | Only the `userId` that triggered the current interaction |
| Wake word | NOT required from the triggering user. Still required from other users. |
| Porcupine | **Resumed** for all users — other users can start a new interaction with the wake word (queued if FollowUp user speaks first) |
| Entry trigger | Cooldown expires |
| Exit → Activated | Triggering user's Discord `speaking` `start` event fires within the window |
| Exit → Idle | 8 seconds elapse with no speech from the triggering user |
| Exit → Activated (queued) | Another user says the wake word — queued normally |

### Implementation in `src/pipeline/orchestrator.ts`

1. Add `'followup'` to the state enum.
2. Track `this.triggeringUserId` (already tracked for Activated — persist it through Speaking and Cooldown).
3. On Cooldown → FollowUp transition:
   - Resume Porcupine on all users.
   - Start an 8-second timer.
   - Listen for `speaking` `start` events from `this.triggeringUserId`.
4. If triggering user speaks within the window:
   - Cancel the timer.
   - Transition directly to Activated (skip wake word detection).
   - Begin buffering their 24kHz audio.
   - Use the same silence detection (1500ms) to trigger batch send.
5. If the timer expires: transition to Idle.
6. If another user says the wake word during FollowUp: queue them normally.

### Implementation in `src/bot/voice.ts`

The `VoiceManager` needs to expose a way for the orchestrator to listen for a specific user's speech without requiring a wake word detection. The simplest approach:

- The orchestrator tells VoiceManager: "notify me when user X starts speaking" (a one-shot listener on the `receiver.speaking` event for that userId).
- VoiceManager emits a `userSpeaking` event when it fires.

### Realtime API consideration

During FollowUp, the Realtime API WebSocket from the previous interaction is already closed (closed after `response.done`). A new WebSocket will be opened when the follow-up question is processed — same as a fresh interaction. This means follow-up questions don't have conversational context from the previous turn.

**Future improvement (not now):** Keep the WebSocket open during FollowUp so the model has conversation history. This requires changing the connection lifecycle from per-request to per-conversation. Defer this — batch mode still works, just without memory of the previous question.

### Acceptance criteria
- [ ] After Relay answers, the same user can ask a follow-up within 8 seconds without saying "Hey Relay"
- [ ] Other users in the channel still need to say "Hey Relay" to trigger Relay
- [ ] If the triggering user doesn't speak within 8 seconds, Relay goes back to Idle
- [ ] If another user says "Hey Relay" during the follow-up window, they get queued
- [ ] The follow-up window duration is configurable via env var

---

## 3. Interruption Handling (Natural Speech Interruption)

### Problem
If Relay is giving an answer and the user wants to stop it, correct it, or change direction, they currently have to wait for the full response to finish. Real conversation doesn't work like that — if you talk over someone, they stop and listen.

### Solution
Two layers of interruption during the Speaking state:

**Layer 1 — Triggering user speaks (no wake word needed):**
The user who asked the question can simply talk over Relay. Relay stops playback immediately and listens to what they're saying. This feels like a natural conversation — you're already talking to Relay, you don't need to re-introduce yourself.

**Layer 2 — Other user says wake word:**
Anyone else in the channel can say "Hey Relay" to interrupt. This requires the wake word because Relay needs to distinguish between someone talking to Relay vs. people having a side conversation.

### Why this is safe
Discord bots do NOT hear their own audio output — `receiver.subscribe()` only returns other users' audio streams. So the triggering user's speech detection won't fire on Relay's own voice. The original reason for pausing Porcupine during Speaking (self-triggering prevention) doesn't actually apply.

### State machine change

**Current:** Porcupine paused during Speaking. No interruption possible.

**New:** During Speaking:
- Monitor Discord `receiver.speaking` `start` events for the **triggering user**.
- Resume Porcupine for **all other users** (wake word required to interrupt).
- On triggering user speech detected OR other user wake word:
  1. Stop the AudioPlayer immediately (`player.stop()`).
  2. Close the Realtime API WebSocket (`realtimeSession.close()`).
  3. Clear any remaining audio buffer.
  4. Transition to Activated for the interrupting user.
  5. Begin buffering their 24kHz audio immediately.

### Implementation in `src/pipeline/orchestrator.ts`

1. On entering Speaking state:
   - Resume Porcupine for all users **except** the triggering user (they interrupt via speech, not wake word).
   - Register a one-shot listener on `receiver.speaking` `start` for `this.triggeringUserId`.
2. If triggering user's `speaking` `start` fires during Speaking:
   - This is a natural interruption — they're talking over Relay.
   - Call `player.stop()` to kill playback.
   - Close the Realtime API WebSocket.
   - Transition to Activated with the same `triggeringUserId`.
   - Begin buffering their 24kHz audio (the question/correction they're now saying).
   - Use the same silence detection (1500ms) to trigger the batch send.
3. If another user's wake word fires during Speaking:
   - Same as above but with the new user's ID.
   - The triggering user loses their conversation priority.

### Implementation in `src/bot/voice.ts`

VoiceManager needs to expose a `onUserSpeaking(userId: string, callback: () => void)` method that the orchestrator calls when entering Speaking state. This registers a one-shot listener on Discord's `receiver.speaking` event filtered to that specific user.

### Edge cases

| Scenario | Behavior |
|----------|----------|
| Triggering user talks over Relay with a correction | Stop playback, capture their speech, process as new question |
| Triggering user talks over Relay with "never mind" / "stop" | Stop playback, capture speech, model hears "never mind" and responds briefly |
| Other user says "Hey Relay" during response | Stop playback, switch to new user, capture their question |
| Triggering user makes a brief noise (cough, "um") | Discord speaking event fires → stops playback. Acceptable trade-off — brief false positives are better than not being interruptible. Silence timeout (1500ms) will catch the case where they don't actually say anything meaningful. |
| Multiple interruptions in quick succession | Each interruption resets: stop playback → Activated → listen. No queuing needed — the latest interruption wins. |

### Acceptance criteria
- [ ] Triggering user can talk over Relay and it stops immediately — no wake word needed
- [ ] The new speech is captured correctly and processed as the next question
- [ ] Other users can interrupt with "Hey Relay" during playback
- [ ] Relay does NOT self-trigger on its own voice during playback
- [ ] Interrupted responses don't leave zombie WebSocket connections or leaked resources
- [ ] Brief accidental triggers (cough during playback) are handled gracefully — Relay stops, waits for real speech, returns to Idle if nothing comes

---

## Implementation Order

1. **Concise answers** — system prompt change only, zero code risk, immediate improvement
2. **Interruption handling** — un-pause Porcupine during Speaking, add stop logic
3. **Follow-up window** — new state, most complex change, do last

Do them in this order. Test each one before moving to the next.

---

## Config additions

Add to `.env.example`:
```
# Follow-up window duration (ms) — how long Relay listens for follow-ups without wake word
FOLLOWUP_WINDOW_MS=8000
```

Add to `src/utils/config.ts`:
```typescript
followup: {
  windowMs: parseInt(process.env.FOLLOWUP_WINDOW_MS ?? '8000', 10),
}
```
