# Get Started — Marathon Voice Bot

Everything is scaffolded. Follow these steps in order.

---

## Before opening Cursor

### 1. Create a Discord Bot Application (5 mins)

1. Go to https://discord.com/developers/applications
2. Click **New Application** → name it "Marathon Voice Bot"
3. Go to **Bot** → click **Reset Token** → copy the token
4. Under **Privileged Gateway Intents**, enable:
   - **Message Content Intent**
   - **Server Members Intent** (optional but useful)
5. Go to **OAuth2** → **URL Generator**
   - Scopes: `bot`, `applications.commands`
   - Bot Permissions: `Connect`, `Speak`, `Use Voice Activity`
   - Copy the generated URL and open it to invite the bot to your server
6. Copy the **Application ID** (on the General Information page) — this is your `DISCORD_CLIENT_ID`

### 2. Get API Keys

| Service | Where | Free Tier |
|---------|-------|-----------|
| **Picovoice** | https://console.picovoice.ai → Profile → Access Key | Free for dev use |
| **Deepgram** | https://console.deepgram.com → API Keys | $200 free credit |
| **ElevenLabs** | https://elevenlabs.io → Profile → API Key | Limited free chars |
| **Anthropic** | https://console.anthropic.com → API Keys | Pay-as-you-go |
| **OpenAI** | https://platform.openai.com → API Keys | Pay-as-you-go |

You only need one of Anthropic or OpenAI for the LLM — we'll test both.

### 3. Train the Wake Word (5 mins)

1. Go to https://console.picovoice.ai
2. Go to **Wake Word** → **Create Wake Word**
3. Type: `hey marathon`
4. Platform: **Windows** (or **Linux** if deploying to a VPS)
5. Click Train → download the `.ppn` file
6. Drop it in the project root as `hey-marathon.ppn`

### 4. Pick an ElevenLabs Voice

1. Go to https://elevenlabs.io/voice-library
2. Browse voices — filter by accent, gender, style
3. For a game assistant: something clear, slightly techy, not too formal
4. Copy the **Voice ID** from the voice's settings
5. Put it in your `.env` as `ELEVENLABS_VOICE_ID`

### 5. Configure Environment

```bash
cd ~/Documents/Code/marathon-voice-bot
cp .env.example .env
# Edit .env and fill in all the values from steps above
```

---

## In Cursor

Open `~/Documents/Code/marathon-voice-bot` in Cursor.

**Read these first** (already in the project):
- `README.md` — project structure and commands
- `.cursor/rules/` — stack, architecture, and audio format rules (loaded automatically)
- `.cursor/skills/` — debug-pipeline and code-review (available on demand)

---

## Build Order — Phase 1: Audio Pipeline

Follow this order strictly. Test each task before moving to the next.

### Task 1: Bot connects to Discord ✓ (scaffolded)

The scaffold already has `src/index.ts`, `src/bot/client.ts`. Just verify it works:

```bash
npm run dev
```

Bot should come online and log `Logged in as Marathon Voice Bot#xxxx`.

If it works → move on.

### Task 2: Slash commands + voice join/leave

Tell Cursor:
> "Wire up the /join and /leave slash commands. When a user runs /join, the bot should join their current voice channel. /leave should disconnect. Use the existing voice.ts and commands.ts stubs. Register commands on bot ready."

Test:
- `/join` → bot appears in your voice channel
- `/leave` → bot disconnects
- `/join` when not in a voice channel → bot tells you to join one first

### Task 3: Audio receive pipeline

Tell Cursor:
> "When the bot is in a voice channel, subscribe to user audio streams using the receiver.speaking event. Decode Opus to PCM using prism-media, then resample from 48kHz stereo to 16kHz mono using ffmpeg-static. For now, just log the buffer sizes to verify audio is flowing. Reference the audio.mdc rule for format specs."

Test:
- Join a voice channel with the bot
- Talk — you should see buffer size logs in the console
- Verify the resampled audio is 16kHz mono (check buffer sizes: 512 samples = 1024 bytes at 16-bit)

### Task 4: Wake word detection

Tell Cursor:
> "Implement wake.ts using @picovoice/porcupine-node. Load the hey-marathon.ppn file from the project root. Feed the 16kHz mono PCM from the audio pipeline into Porcupine in 512-sample frames. When the wake word is detected, log the detection with the user ID. Reference the audio.mdc rule for frame requirements."

Test:
- Say "hey marathon" in the voice channel
- Console should log the detection with your user ID
- Normal speech should NOT trigger it

If you don't have the custom .ppn yet, use a built-in keyword ("porcupine") for testing:
```typescript
import { BuiltinKeyword } from '@picovoice/porcupine-node';
// Use BuiltinKeyword.PORCUPINE instead of the .ppn path
```

### Task 5: Audio playback

Tell Cursor:
> "When the wake word is detected, play a short confirmation tone through the Discord voice channel. Create a simple sine wave tone programmatically (or use a short audio file). Use createAudioResource and AudioPlayer from @discordjs/voice. The bot should be able to receive audio and play back simultaneously."

Test:
- Say the wake word → hear a confirmation tone in Discord
- Other people in the channel should hear it too
- Bot should continue listening after playing the tone

### Task 6: Integration test

All of Phase 1 working together:
- [ ] Bot joins with `/join`
- [ ] Audio receive pipeline captures and resamples user speech
- [ ] Wake word detection triggers on "hey marathon" (or test keyword)
- [ ] Confirmation tone plays in Discord on detection
- [ ] Bot leaves cleanly with `/leave`
- [ ] No crashes after 10+ minutes of running
- [ ] Measure latency: wake word → tone playing (target: <200ms)

**When Phase 1 is done,** plan Phase 2 (wiring up STT → LLM → TTS).

---

## Troubleshooting

### Bot can't hear me
- Check `selfDeaf: false` in the joinVoiceChannel call
- Check the bot has `Connect` + `Use Voice Activity` permissions
- Make sure you're subscribing to the right userId

### Opus decode errors
- Install `@discordjs/opus` (not `opusscript` — it's slower and buggier)
- On Windows, you may need Visual Studio Build Tools for native compilation

### FFmpeg not found
- `ffmpeg-static` should handle this, but verify: `require('ffmpeg-static')` returns a path
- If it doesn't, install FFmpeg system-wide via `winget install ffmpeg`

### Porcupine errors
- `InvalidArgumentError` — wrong platform for the .ppn file (Windows vs Mac vs Linux)
- `ActivationError` — bad access key, check PICOVOICE_ACCESS_KEY
- No detections — verify audio is actually 16kHz mono, log raw PCM values

### Build errors
- `tsx` handles TypeScript directly for dev. `tsc` for production builds.
- If native modules fail to compile: `npm install --build-from-source`

---

## Reference Links

| Resource | URL |
|----------|-----|
| discord.js voice guide | https://discord.js.org/#/docs/voice |
| Porcupine Node.js docs | https://picovoice.ai/docs/quick-start/porcupine-nodejs/ |
| Picovoice Console | https://console.picovoice.ai |
| Deepgram Node SDK | https://github.com/deepgram/deepgram-node-sdk |
| ElevenLabs docs | https://elevenlabs.io/docs |
| Working Discord + Porcupine example | https://github.com/kmatic/Voice-Recognition-Discord-Bot |
