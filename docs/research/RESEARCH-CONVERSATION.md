# Voice Conversation Patterns Research Brief
**Topic:** Interruption (barge-in), follow-up windows, multi-user turn-taking  
**For:** Discord voice bot using OpenAI Realtime API  
**Researched:** 2026-03-18  

---

## TL;DR — Key Findings

1. **Keeping the WebSocket open is the right architecture.** One WebSocket per conversation session, not per-request. The Realtime API is explicitly designed for this — the session maintains conversation state, context is retained across turns, and there is prompt caching to reduce cost on subsequent turns.

2. **Barge-in with server VAD is built-in, not manual.** When `server_vad` or `semantic_vad` is enabled, the API *automatically* cancels any in-progress response when speech is detected. You don't send `response.cancel` manually — the server does it. You just need to clear your local audio queue on `input_audio_buffer.speech_started`.

3. **Pipecat does NOT have a Discord transport.** Its transports are Daily (WebRTC), SmallWebRTC, WebSockets (Twilio, Telnyx, FastAPI), and LiveKit. No Discord integration exists. Adopting Pipecat would require you to build your own Discord transport layer — not worth it for this use case.

4. **The conversation history problem is real.** When the bot's audio is interrupted mid-stream, the server's conversation history will contain the *full* response (what the model generated), but the user only *heard* a portion of it. You need to truncate the server-side conversation item to match what was actually played. The mechanism is `output_audio_buffer.clear` (which also truncates automatically) or the legacy `conversation.item.truncate`.

5. **Maximum session duration is 60 minutes.** After that you need a new WebSocket. Plan for graceful reconnection that carries over conversation context.

---

## 1. Barge-In / Interruption Patterns

### How production voice assistants handle it

**Alexa / Google Assistant / Siri:** All use the same basic approach: continuous VAD on the input stream. When voice energy above a threshold is detected while audio is playing out, they:
1. Immediately mute/stop the output
2. Capture the user's new utterance  
3. The output audio that was in-flight (buffered but not yet played through speakers) is discarded

The key insight from telephony/IVR systems: **barge-in detection latency is typically 50–150ms** from when speech starts to when playback stops. This is achievable but requires VAD running concurrently with playback, not sequentially.

**The fundamental challenge:** Audio is streamed faster than it's played. When a response is interrupted, you may have received (and buffered) far more audio than the user has heard. You must track "how much has actually been played" to tell the API what to truncate.

---

### OpenAI Realtime API — Interruption Mechanics

#### With `server_vad` enabled (recommended for barge-in)

This is the clean path. Configure it at session start:

```json
{
  "type": "session.update",
  "session": {
    "turn_detection": {
      "type": "server_vad",
      "threshold": 0.5,
      "prefix_padding_ms": 300,
      "silence_duration_ms": 500,
      "interrupt_response": true
    }
  }
}
```

Or use `semantic_vad` for smarter endpoint detection (less likely to false-trigger on "um" or mid-sentence pauses):

```json
{
  "type": "session.update", 
  "session": {
    "turn_detection": {
      "type": "semantic_vad",
      "eagerness": "medium",
      "interrupt_response": true
    }
  }
}
```

**What happens automatically when the user speaks during a response:**

1. Server detects speech → sends `input_audio_buffer.speech_started`  
2. Server **automatically cancels the in-progress response** → sends `response.cancelled`  
3. Server sends `output_audio_buffer.cleared` (if using WebRTC output audio buffer)  
4. Bot should: **stop local audio playback immediately**, **clear local audio queue**

**Important:** The `interrupt_response: true` flag in `turn_detection` is what triggers the automatic cancellation. Without it, speech detection won't auto-cancel the response.

The key event to listen for is `input_audio_buffer.speech_started`:

```javascript
ws.on('message', (data) => {
  const event = JSON.parse(data);
  
  if (event.type === 'input_audio_buffer.speech_started') {
    // USER IS SPEAKING — stop Discord audio playback immediately
    stopPlayback();
    clearAudioQueue();
    // Note: server has already cancelled the response
  }
  
  if (event.type === 'response.audio.delta') {
    // Accumulate and track playback position
    audioQueue.push(event.delta);
  }
});
```

#### With `turn_detection: null` (your current architecture — manual cancellation required)

Since you currently have VAD disabled, barge-in requires:

1. Detect user speech via Discord's `receiver.speaking` events
2. **Manually send `response.cancel`** to stop generation
3. Send `output_audio_buffer.clear` to truncate the conversation on the server to what was actually played
4. Stop local playback, clear queue
5. Buffer the new user audio, commit it, create a new response

```javascript
// Client sends to cancel:
ws.send(JSON.stringify({ type: 'response.cancel' }));

// Then clear the output buffer (this also truncates conversation):
ws.send(JSON.stringify({ type: 'output_audio_buffer.clear' }));
```

**The tracking problem (critical):** The `output_audio_buffer.clear` event truncates the conversation to match what was played. But you need to have been tracking which audio chunks were actually played out vs. just received. 

The WorkAdventure pattern (their production implementation) tracks this by:
- Assigning an auto-incremented ID to each PCM chunk
- Having the AudioWorklet send back an acknowledgement when each chunk actually plays
- On interruption: using the last-played item ID and sample count with `cancelResponse(itemId, sampleCount)`

For Discord (Node.js), the equivalent is tracking your opus/PCM packet playback position through Discord's voice connection:

```javascript
let lastPlayedItemId = null;
let samplesPlayed = 0;

// Track as audio chunks arrive
ws.on('message', (data) => {
  const event = JSON.parse(data);
  if (event.type === 'response.audio.delta') {
    const samples = base64ToPCM(event.delta);
    trackPending(event.item_id, samples);
  }
});

// Track as Discord confirms playback (via AudioPlayer events)
audioPlayer.on('stateChange', (oldState, newState) => {
  if (newState.status === 'playing') {
    markSamplesAsPlayed(currentChunkSamples);
  }
});

// On interruption:
async function handleBargein() {
  ws.send(JSON.stringify({ type: 'response.cancel' }));
  ws.send(JSON.stringify({ type: 'output_audio_buffer.clear' }));
  stopDiscordPlayback();
  clearQueue();
}
```

---

### Pipecat's Interruption Architecture

Pipecat uses a frame-based pipeline. Interruption flows as special frames through the pipeline:

```python
from pipecat.frames.frames import (
    StartInterruptionFrame,  # User started speaking (barge-in)
    StopInterruptionFrame,   # User stopped speaking  
    CancelFrame,             # Cancel current processing
    UserStartedSpeakingFrame,
    UserStoppedSpeakingFrame,
)
```

When VAD detects user speech:
1. Transport pushes `UserStartedSpeakingFrame` upstream
2. This generates `StartInterruptionFrame`
3. Each processor in the pipeline that receives `StartInterruptionFrame` stops its current work
4. TTS processor stops sending audio, LLM processor stops generation
5. Audio output transport flushes its buffer

**False interruption handling (Pipecat does this):** If a `StartInterruptionFrame` fires but no transcription arrives within `false_interruption_timeout` (default ~1s), Pipecat treats it as a false interruption and resumes the bot's speech from where it left off. This handles coughs, background noise, brief non-verbal sounds.

**Pipecat also has interruption strategies** — you can require minimum words or minimum audio volume before an interruption is registered:
```python
from pipecat.audio.interruption_strategies import MinimumWordsInterruptionStrategy

pipeline = Pipeline([
    transport.input(),
    stt,
    MinimumWordsInterruptionStrategy(min_words=3),  # ignore <3 word interruptions
    llm,
    tts,
    transport.output()
])
```

---

### LiveKit's Interruption Architecture

LiveKit's `AgentSession` handles this automatically:

```python
session = AgentSession(
    allow_interruptions=True,
    min_interruption_duration=0.5,  # seconds of speech before interrupting
    min_interruption_words=2,       # words before interruption triggers
    false_interruption_timeout=1.0, # wait this long before confirming
    resume_false_interruption=True, # resume speaking after false interruption
)
```

On interruption, LiveKit automatically truncates the conversation history to only include what the user actually heard — it tracks this internally.

---

## 2. Conversation Sessions / Follow-Up Windows

### Industry Benchmarks

| Assistant | Follow-up Duration | Indicator | Notes |
|-----------|-------------------|-----------|-------|
| Alexa Follow-Up Mode | **5 seconds** | Blue ring stays lit | Still uses VAD to detect speech start within window |
| Google Continued Conversation | **8 seconds** | LED stays lit | Same VAD-based approach |
| Siri | ~5 seconds | Listening indicator | iOS-only |
| Telephony IVR (typical) | Configurable, 3–10s | Tone/prompt | Often uses re-prompt after silence |

**Common design choices:**
- Visual/audio indicator that the window is open (LED, sound)
- Silence-based timeout (not a fixed timer from response end, but a timer that resets if user speaks)  
- No wake word needed within window, but conversation is still user-to-bot only (doesn't pick up side conversations)
- The timeout starts from when the *response ends*, not when speech stops

**Our 8-second window** aligns with Google's approach — this is a sensible default. Consider making it configurable per-channel or user-preference.

---

### OpenAI Realtime API — Multi-Turn Session Design

**Yes, keep the WebSocket open.** This is the intended usage pattern. One WebSocket per conversation session.

Key facts confirmed from official docs:
- **Session max duration: 60 minutes** — you'll need reconnection logic for long conversations
- **Context is fully retained within a session** — every turn's input and output is added to the server-side Conversation. Subsequent turns see the full history automatically.
- **Prompt caching applies** — earlier turns are cached, so turn 2 costs less than turn 1 for the same input tokens. Cache rate is best when you don't modify earlier conversation items.
- **No cost for idle connection** — "There is no cost currently for network bandwidth or connections." You only pay when a Response is created.
- Each turn costs more as history grows (whole conversation is sent as input), but caching dramatically reduces this.

**Architecture for persistent session:**

```javascript
class ConversationSession {
  constructor() {
    this.ws = null;
    this.isActive = false;
    this.followUpTimer = null;
    this.FOLLOW_UP_WINDOW_MS = 8000;
  }

  async open(userId) {
    this.ws = new WebSocket('wss://api.openai.com/v1/realtime?model=gpt-4o-realtime-preview');
    // ... auth headers ...
    
    this.ws.on('open', () => {
      this.ws.send(JSON.stringify({
        type: 'session.update',
        session: {
          turn_detection: {
            type: 'server_vad',
            interrupt_response: true,
            silence_duration_ms: 800
          },
          // ... other config ...
        }
      }));
    });
  }

  onBotFinishedSpeaking() {
    // Start follow-up window
    this.followUpTimer = setTimeout(() => {
      this.endSession();
    }, this.FOLLOW_UP_WINDOW_MS);
  }

  onUserStartedSpeaking() {
    // User speaking — cancel any pending close timer
    if (this.followUpTimer) {
      clearTimeout(this.followUpTimer);
      this.followUpTimer = null;
    }
  }

  endSession() {
    this.ws.close();
    this.ws = null;
    this.isActive = false;
  }
}
```

**Context retention confirmation:** The `openai/openai-realtime-agents` repo uses a single WebSocket for multi-turn agentic flows. The `RealtimeSession` SDK class "automatically handles multiple turns by maintaining a connection with the underlying transport layer."

---

## 3. OpenAI Realtime API — Deep Dive on Events

### Full Interruption Event Sequence (server_vad mode)

```
[User speaks while bot is playing audio]

SERVER → CLIENT: input_audio_buffer.speech_started
  { type: "input_audio_buffer.speech_started", item_id: "...", audio_start_ms: ... }

SERVER → CLIENT: response.cancelled  (auto, because interrupt_response: true)
  { type: "response.cancelled", response_id: "...", output: [...truncated...] }

SERVER → CLIENT: output_audio_buffer.cleared
  { type: "output_audio_buffer.cleared" }

[New user speech captured by VAD, committed automatically]

SERVER → CLIENT: input_audio_buffer.speech_stopped
SERVER → CLIENT: input_audio_buffer.committed
SERVER → CLIENT: conversation.item.added  (new user turn)

[VAD triggers new response automatically if create_response: true]
SERVER → CLIENT: response.created
SERVER → CLIENT: response.audio.delta (new response streaming...)
```

### Manual VAD Mode — What You Send

With `turn_detection: null` (current architecture):
```javascript
// 1. Cancel in-flight response
ws.send(JSON.stringify({ type: 'response.cancel' }));

// 2. Clear output buffer (truncates conversation to what was played)
ws.send(JSON.stringify({ type: 'output_audio_buffer.clear' }));

// 3. Stream new user audio 
ws.send(JSON.stringify({ 
  type: 'input_audio_buffer.append',
  audio: base64PCMChunk 
}));

// 4. Commit when user stops
ws.send(JSON.stringify({ type: 'input_audio_buffer.commit' }));

// 5. Trigger response
ws.send(JSON.stringify({ type: 'response.create' }));
```

### What happens if you send audio while a response is streaming?

- With `server_vad`: the server detects speech in your audio stream and **auto-cancels** the current response
- With `turn_detection: null`: appending to `input_audio_buffer` while a response streams does **NOT** auto-cancel. You must manually send `response.cancel` first.
- Sending `response.cancel` immediately stops generation; server emits `response.cancelled`

### Cost Implications of Persistent Sessions

From the official docs:
- **No cost for idle connection time** — only charged per-Response
- **Caching reduces repeat costs** — earlier turns cached, so multi-turn sessions get cheaper per-turn as history stabilizes
- **Truncation configuration matters** — `session.truncation.retention_ratio: 0.8` means when context limit is hit, it drops 20% more than needed to extend cache life
- **Idle 8-second follow-up window costs nothing** unless the user speaks and triggers a response
- **Example:** 1000ms of user audio = 10 input audio tokens. A short follow-up "What time is it?" might be 30-50 tokens of user audio. Response output audio ~50-100ms/token.

**Cost optimization for follow-up window:**
```json
{
  "type": "session.update",
  "session": {
    "truncation": {
      "type": "retention_ratio",
      "retention_ratio": 0.8,
      "token_limits": {
        "post_instructions": 8000
      }
    }
  }
}
```

---

## 4. Discord-Specific Considerations

### Multi-Turn Discord Voice Bots

No well-maintained open-source Discord voice bots implement proper barge-in + follow-up sessions. The field is sparse:

- **Emmanuek5/openai-realtime-discordbot**: Uses per-request WebSocket (your current pattern). Doesn't implement barge-in or follow-up windows. Good baseline for the Discord/Discord.js audio pipeline.
- **Eidenz/Discord-VC-LLM**: LLM-based voice chat, no barge-in, no Realtime API.
- Most others are music bots or joke bots.

**The Discord-specific gap:** Nobody has open-sourced a production-quality Discord bot with server_vad-style barge-in because the challenge is unique to Discord: you're receiving audio from Discord's receiver (mixed per-user Opus streams), not directly from a microphone. Discord's receiver gives you per-user audio but it's already processed by Discord's client-side AEC.

### Echo Cancellation in Discord

**Discord does NOT do server-side AEC for bots.** Here's the reality:

1. **Discord client users** (people in the channel with Discord clients) DO get AEC applied by their Discord client app — it cancels the bot's audio output from being picked up by their microphone. So `User A` using Discord on their laptop won't feed back the bot's audio through their mic.

2. **The bot itself** receives raw audio from Discord's voice server. If the bot is playing audio back to the channel while simultaneously receiving audio, it will receive its own output back — but this comes through as the Discord "bot" user's audio stream, not the human users' streams.

3. **Practical implication:** When your Porcupine wake word detector is listening, and your bot is also playing audio, Porcupine may detect the bot's own audio as containing the wake word phrase. This is a real problem and requires **muting the listener while speaking**, or maintaining a "currently speaking" flag that prevents wake word detection.

4. **Server VAD and self-echo:** If you switch to server_vad with a persistent WebSocket, you'll be streaming audio from all users while the bot speaks. The server VAD will see the bot's own audio (echoed back through channel members' microphones on loud speakers) as user speech. **This is why production systems use push-to-talk or speaker suppression during playback.**

**Mitigation strategies:**
- Stop streaming to the Realtime API input buffer while the bot is playing (simplest, but breaks barge-in)
- Use per-user audio streams (Discord.js receiver supports this) and only stream the specific user who is in the conversation session
- Apply a server-side "speaking" lock: track bot speaking state, and during playback only allow interruption from the active conversation user, not others

### User Attribution and "Who Is Talking to the Bot?"

Discord gives you per-user Opus streams through `VoiceReceiver`. The key pattern for multi-user environments:

```javascript
receiver.subscribe(userId, { end: { behavior: EndBehaviorType.AfterSilence, duration: 1500 } });
// This subscribes to one specific user's audio stream
```

**Conversation priority model** (recommended for your use case):
1. **Wake word triggers conversation lock** — `userId` becomes the "active" user
2. Only the active user's audio is streamed to the Realtime API
3. Other users' audio is still monitored for wake words (but not streamed to the API)
4. After 8s of silence post-response, conversation lock is released
5. On `response.cancelled` (barge-in), the active user's new audio is already being streamed — no re-lock needed

```javascript
class ConversationManager {
  activeUserId = null;
  session = null;

  async handleWakeWord(userId) {
    if (this.activeUserId && this.activeUserId !== userId) {
      // Another user said the wake word while someone else has priority
      // Decide: reject, queue, or take over
      return;
    }
    this.activeUserId = userId;
    if (!this.session) {
      this.session = new ConversationSession();
      await this.session.open(userId);
    }
    // Subscribe only to this user's audio
    this.receiver.subscribe(userId);
  }

  handleSessionEnd() {
    this.activeUserId = null;
    this.session = null;
  }
}
```

---

## 5. Pipecat Framework Assessment

### What Pipecat Is

Pipecat is a Python framework for voice AI pipelines. It uses a frame-based architecture where audio, text, and control signals flow as typed frames through a pipeline of processors.

**Transports supported:**
- Daily.co (WebRTC)
- SmallWebRTC (generic WebRTC)
- LiveKit (WebRTC)
- FastAPI WebSockets (used for Twilio, Telnyx, generic WebSocket clients)
- Twilio Media Streams
- Telnyx

**No Discord transport.** Building one would require implementing the Discord voice protocol (Opus over UDP), Discord's `receiver` subscription model, and the frame injection/extraction hooks. Doable, but non-trivial.

### What Pipecat Gives You

What you'd gain:
- Built-in VAD (Silero VAD)
- Interruption frame propagation — automatic stop-everything on `StartInterruptionFrame`
- False interruption detection + resume
- STT/TTS pipeline management
- Interruption strategies (min words, min volume)
- Pipecat Flows for complex conversation state machines

What you'd have to build:
- Discord transport (Opus in/out, per-user streams, bot state)
- Wake word integration (Picovoice doesn't have a Pipecat plugin)
- Multi-user priority management

**Verdict: Not worth adopting for this project.** Your bottleneck is the Discord integration layer, which Pipecat can't help with. The patterns Pipecat implements (VAD, interruption frames, false-interruption detection) are things you can implement directly in your existing bot with ~200-300 lines of code. Reserve Pipecat for a future web-based or telephony-based voice agent.

### Barge-In Latency with Pipecat

Known issue: even with Pipecat's interruption handling, there's typically a 50–200ms "flash" of audio after the user starts speaking before the bot stops. This is because:
1. VAD fires on the first audio frame containing speech
2. `StartInterruptionFrame` propagates through the pipeline
3. The audio queue in the output transport still has buffered frames

This is not Pipecat-specific — it's inherent to any buffered audio system. The only way to reduce it is smaller audio buffers (higher latency risk) or pre-emptive silencing.

---

## 6. Edge Cases and Gotchas

### False Interruptions

**Production approach (from LiveKit and Pipecat):**
1. On VAD trigger: immediately flag "possibly interrupted" but don't confirm yet
2. Wait for STT output (or a short timeout, ~500ms–1s)
3. If STT returns at least 2–3 words, confirm interruption
4. If nothing arrives in the timeout, resume speaking from where interrupted

**For Discord (VAD-only, no real-time STT):** You don't have real-time STT to confirm words. Options:
- Use `min_speaking_duration` threshold — require X seconds of continuous speech before triggering barge-in (300–500ms works well)
- Use the Porcupine-VAD approach: only interrupt if the user's energy is above a threshold
- Accept occasional false interruptions (coughs, chair noises) in the first version; add confirmation logic later

### Echo and Self-Audio

When your bot plays audio to Discord and has a persistent stream going into the Realtime API:
- **Users on headphones:** No echo. Their Discord client does AEC, the bot's audio won't come through their mic.
- **Users on speakers:** Discord client-side AEC handles most of it, but loud environments or laggy AEC can cause leakage.
- **Critical:** During bot playback, mute or gate the input buffer to the Realtime API. Resume listening ~200ms after playback ends to avoid the tail-end echo.

```javascript
player.on('stateChange', (oldState, newState) => {
  if (newState.status === AudioPlayerStatus.Idle) {
    // Playback finished — wait briefly, then resume input streaming
    setTimeout(() => startStreamingToAPI(), 200);
  }
  if (newState.status === AudioPlayerStatus.Playing) {
    // Bot speaking — stop streaming user audio (unless implementing barge-in)
    if (!bargeinEnabled) stopStreamingToAPI();
  }
});
```

### Cancelling a Response Mid-Stream — Cleanup Required?

When `response.cancel` is sent:
1. Server stops generating immediately
2. Server sends `response.cancelled` with partial output
3. The partial response IS added to conversation history (truncated)
4. `output_audio_buffer.clear` then trims the conversation item to what was actually played

**No cleanup needed on your end** beyond clearing your local audio queue. The server handles conversation state. The truncation is idempotent — if you accidentally send `output_audio_buffer.clear` when nothing is playing, it's a no-op.

### Interruption Detection Latency

Realistic latency breakdown for the bot to stop speaking after user starts:

| Step | Time |
|------|------|
| User starts speaking | 0ms |
| Discord sends audio packet to bot | +20–50ms |
| Bot's VAD or speaking event fires | +50–150ms (Porcupine is ~50ms, Discord speaking events ~100–200ms) |
| `response.cancel` sent + ACK | +50–100ms |
| Local audio playback stops | +0ms (immediate if you clear the queue) |
| **Total perceived latency** | **~150–400ms** |

This is acceptable for voice. Alexa/Google are in the 200–500ms range. Under 500ms feels natural; over 1s feels broken.

**Note:** Discord's `receiver.speaking` event has known latency — it fires ~100–200ms after the user actually starts speaking. If you want faster barge-in, implement a lightweight energy-based VAD on the incoming audio frames rather than relying on Discord's speaking events.

### Session Duration Management

Max session is 60 minutes. For a Discord bot this is fine — nobody has a 60-minute single conversation with a voice bot. But implement graceful reconnection anyway:

```javascript
ws.on('close', (code, reason) => {
  if (this.conversationActive) {
    // Reconnect and restore context
    // Option A: If using store=true, use previous_response_id to continue chain
    // Option B: Close session gracefully, require new wake word
    this.reconnect();
  }
});
```

---

## 7. Recommended Architecture

Based on this research, here's the recommended implementation pattern:

### Session Lifecycle

```
[Idle] → wake word detected → [Opening session] → WS connected → [In conversation]
                                                                        ↓
                                                          user speaks → bot responds
                                                                        ↓
                                                          bot finishes → [Follow-up window 8s]
                                                                        ↓
                                                          user speaks → [In conversation]
                                                          OR
                                                          8s timeout → [Idle] → close WS
```

### Configuration Recommendation

Switch from `turn_detection: null` to `server_vad` or `semantic_vad` with `interrupt_response: true`. This eliminates the manual interruption complexity and gives you barge-in for free.

The one downside: server VAD requires you to stream audio continuously, not in a post-silence batch. This is a bigger architecture change (streaming vs. batch), but it's the right architecture for a natural conversation bot. Keep batching only if latency is acceptable and implementation simplicity matters more.

**For a simpler first implementation** that doesn't change the batch architecture:
1. Keep `turn_detection: null`
2. Open WebSocket on wake word detection (not after silence — on wake word)
3. Stream audio chunks to the API in real-time (not batch)
4. On Discord's `speaking: false` event for the active user → commit + trigger response
5. On Discord's `speaking: true` for the active user while a response is streaming → `response.cancel` + `output_audio_buffer.clear` + re-stream
6. Track follow-up window with a timer reset on each response completion

### Switching to Streaming (Recommended)

The batch pattern sends audio to a new WebSocket after the user stops speaking. Switching to streaming means:
1. Open WebSocket on wake word (or keep alive)
2. Start streaming audio chunks immediately when the user starts speaking
3. Continue streaming until silence detection
4. Use server VAD to auto-commit and auto-respond

This gets you barge-in, lower first-word latency, and simpler state management.

---

## 8. Sources

- OpenAI Realtime API docs: https://platform.openai.com/docs/guides/realtime
- OpenAI Realtime VAD docs: https://platform.openai.com/docs/guides/realtime-vad  
- OpenAI Realtime cost docs: https://platform.openai.com/docs/guides/realtime-costs
- OpenAI Realtime conversations guide: https://platform.openai.com/docs/guides/realtime-conversations
- WorkAdventure interruption guide: https://docs.workadventu.re/blog/realtime-api-interrupting-the-model/
- LiveKit turns docs: https://docs.livekit.io/agents/logic/turns/
- Pipecat interruption strategies: https://docs.pipecat.ai/server/utilities/interruption-strategies
- Pipecat transports (Daily, LiveKit, WebSockets only — no Discord): confirmed via GitHub search
- M Sea Bass interruption tutorial: https://medium.com/@m_sea_bass/step-by-step-guide-interruption-management-with-openai-realtime-api-cc0051ab5d21
