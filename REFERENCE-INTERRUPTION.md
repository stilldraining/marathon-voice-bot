# Reference: Implementing Barge-In with OpenAI Realtime API over WebSocket

## The Core Problem

With WebSocket transport, the OpenAI Realtime API does NOT automatically handle interruption the way WebRTC does. With WebRTC, the server tracks how much audio the client has played and auto-truncates on interruption. With WebSocket, the server sends audio faster than you can play it — so when the user interrupts, the server doesn't know how much was actually heard.

## The Solution (Two Parts)

### Part 1: Let the API hear the user during Speaking

The user's audio MUST keep flowing to the Realtime API WebSocket during the Speaking state. Currently the bot likely stops forwarding audio when it enters Speaking. Fix:

- During an active conversation (after wake word, before idle timeout), stream the triggering user's 24kHz audio to the WebSocket **at all times** — Idle, Active, Speaking, doesn't matter.
- Discord bots cannot hear their own audio output (`receiver.subscribe()` only returns other users' audio). There is NO echo problem. No suppression needed.
- Use `server_vad` (or `semantic_vad`) with `create_response: true` and `interrupt_response: true`.

When the API detects the user speaking during a response, it will:
1. Fire `input_audio_buffer.speech_started` 
2. The response generation is interrupted server-side

### Part 2: Stop local playback and truncate conversation

When you receive `input_audio_buffer.speech_started` while in Speaking state:

1. **Stop the AudioPlayer immediately**: `player.stop()`
2. **Track how much audio was actually played.** This is critical — the API has sent more audio than the user heard. The conversation history needs to be truncated to what was actually played.
3. **Send `conversation.item.truncate`** with the item ID and the audio sample count that was actually played:

```typescript
// When playing audio, track samples played
let currentItemId = '';
let samplesPlayed = 0;

// On each audio chunk played through Discord:
samplesPlayed += chunk.length / 2; // 16-bit = 2 bytes per sample

// When interrupted:
ws.send(JSON.stringify({
  type: 'conversation.item.truncate',
  item_id: currentItemId,
  content_index: 0,
  audio_end_ms: Math.floor((samplesPlayed / 24000) * 1000)
}));
```

4. **Clear any buffered audio** that hasn't been played yet.
5. **The API will then process the user's new speech** and generate a new response.

### Why Sample Tracking Matters

From the WorkAdventure blog (confirmed working implementation):

> "When you say 'Wait!', you heard only the beginning of the story. But the model has already generated and sent the entire story. So each time there is an interruption, you must revert the conversation to the point where the user interrupted."

If you don't truncate, the model thinks the user heard the entire previous response. The conversation history is wrong and follow-up responses won't make sense.

## Simplified Approach (If Sample Tracking Is Too Complex)

If precise sample tracking is too difficult with Discord's AudioPlayer:

1. Keep streaming user audio to the API at all times during active conversation.
2. On `input_audio_buffer.speech_started` during Speaking:
   - Stop the AudioPlayer
   - Send `response.cancel` to cancel the current response
   - Do NOT try to truncate — just cancel
   - The API will process the new user speech and respond
3. Accept that the conversation history may be slightly off (the model thinks the user heard more than they did). For a game Q&A bot, this is fine — answers are short and independent.

This is less correct than full sample tracking but much simpler to implement and good enough for the use case.

## State Machine (Simplified)

```
Idle (Porcupine only, no WebSocket)
  │
  ▼ wake word detected
Connecting (open WebSocket, configure session)
  │
  ▼ session.created
Active (streaming user 24kHz audio to API continuously)
  │
  ├─── server_vad detects speech end → API auto-generates response
  │                                      │
  │                                      ▼
  │                              Speaking (playing response audio)
  │                                      │
  │    ├── response.done → back to Active, reset idle timer
  │    └── input_audio_buffer.speech_started → BARGE-IN:
  │         1. player.stop()
  │         2. response.cancel (or conversation.item.truncate)
  │         3. clear audio buffer
  │         4. stay in Active — API processes new speech
  │
  └─── 8s no user audio → close WebSocket → Idle
```

Key: user audio flows to the WebSocket in BOTH Active and Speaking states. Never stop it during an active conversation.

## Audio Pipeline During Active Conversation

```
User's Discord audio (48kHz stereo Opus)
  → ResilientOpusDecoder → 48kHz stereo PCM
  → FFmpeg resample → 24kHz mono PCM
  → base64 encode → input_audio_buffer.append → WebSocket
  
  (this never stops during Active or Speaking)

API response audio (24kHz mono PCM)
  → base64 decode → convert to 48kHz stereo
  → AudioPlayer → Discord voice channel
  
  (stopped on barge-in via player.stop())
```

## Session Configuration

```typescript
{
  type: 'session.update',
  session: {
    instructions: SYSTEM_PROMPT,
    modalities: ['audio', 'text'],
    voice: 'ash',
    input_audio_format: 'pcm16',
    output_audio_format: 'pcm16',
    input_audio_transcription: { model: 'gpt-4o-mini-transcribe' },
    turn_detection: {
      type: 'semantic_vad',      // or 'server_vad'
      interrupt_response: true,  // API-side interruption support
      create_response: true,     // auto-create response on speech end
    },
  },
}
```

## References

- OpenAI Realtime conversations guide: https://developers.openai.com/api/docs/guides/realtime-conversations
- WorkAdventure interruption implementation: https://docs.workadventu.re/blog/realtime-api-interrupting-the-model/
- OpenAI Realtime console cancelResponse: https://github.com/openai/openai-realtime-console
