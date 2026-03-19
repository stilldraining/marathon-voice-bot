# Streaming + Server VAD Architecture Notes

**Date:** 2026-03-18
**Status:** Active — monitoring for issues

## What Changed

Rearchitected from **per-request batch WebSocket** to **persistent streaming session** with `semantic_vad`.

### Before (batch mode)
1. Wake word → state `activated`
2. Buffer user audio until Discord `speaking: end` + 1500ms silence
3. Open new WebSocket, send entire audio as one batch, commit, request response
4. Close WebSocket after response

### After (streaming mode)
1. Wake word → open WebSocket immediately
2. Stream audio continuously to the API in real-time
3. `semantic_vad` with `interrupt_response: true` handles turn detection
4. Session stays alive for follow-ups (8s window)
5. Barge-in: user speaks during response → server auto-cancels

## Why Streaming + VAD Failed Before (Phase 2)

In the original Phase 2 implementation, we tried `semantic_vad` with continuous streaming and it failed because:

1. **Missed utterances:** The WebSocket was opened *before* the user started speaking, but the wake word audio leaked into the input buffer. The server VAD thought the wake word was the start of the question.
2. **Premature responses:** Server VAD committed audio too early (mid-sentence pauses were interpreted as end-of-turn).
3. **No audio buffering during connection:** The ~1.2s connection time meant the start of the user's question was missed.

## What's Different Now

1. **Audio buffering during connection:** Audio is buffered from wake word detection until the WebSocket connects, then flushed. No lost audio.
2. **`semantic_vad` instead of `server_vad`:** Semantic VAD uses contextual understanding of speech patterns, not just silence duration. It's much less likely to false-trigger on mid-sentence pauses or "um"s.
3. **Per-user audio streaming:** Only the active user's audio goes to the API. Other users' audio only goes through Porcupine for wake word detection. No crosstalk.
4. **Conversation continuity:** Session stays alive across turns, so the model has context from previous questions. Follow-up questions don't need re-explanation.

## Known Risks

### 1. Semantic VAD eagerness
The `eagerness` parameter is set to `"medium"`. If it cuts off users mid-sentence:
- Try `"low"` for more patient listening
- If still problematic, switch to `server_vad` with `silence_duration_ms: 800`

### 2. Echo on speakers
Discord client-side AEC handles echo for headphone users. Users on speakers may leak the bot's audio back through their mic. Mitigations:
- Semantic VAD should distinguish between real speech and echo
- If problematic: gate input audio streaming during bot playback (breaks barge-in)

### 3. Background noise triggers
If background noise causes false VAD triggers:
- Increase `eagerness` to `"low"`
- Consider gating audio streaming when no recent `speaking: start` event from Discord

## Fallback: Return to Batch Mode

If streaming + VAD fails again, revert these changes:

1. In `realtime.ts`: change `turn_detection` back to `null`
2. In `orchestrator.ts`: 
   - Re-add `handleSpeechEnd()` method
   - Change `forwardAudio` to buffer instead of stream
   - On speech end: send batch, commit, request response
3. In `voice.ts`:
   - Re-add silence timer on `speaking: end` event
   - Call `orchestrator.handleSpeechEnd()` on timeout

The git history has the batch implementation for reference.

## Session Config Reference

```json
{
  "turn_detection": {
    "type": "semantic_vad",
    "eagerness": "medium",
    "interrupt_response": true,
    "create_response": true
  }
}
```

### Tuning `eagerness`
| Value | Behavior |
|-------|----------|
| `"high"` | Responds quickly, may cut off long sentences |
| `"medium"` | Balanced — good default |
| `"low"` | More patient, waits longer for user to finish |

### Tuning for `server_vad` (alternative)
```json
{
  "turn_detection": {
    "type": "server_vad",
    "threshold": 0.5,
    "prefix_padding_ms": 300,
    "silence_duration_ms": 800,
    "interrupt_response": true
  }
}
```
