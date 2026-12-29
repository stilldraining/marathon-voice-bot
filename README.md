# Marathon Voice Bot

A Discord voice bot that answers questions about the game Marathon while you play.

Say "Hey Relay" in a voice channel, ask your question, and Relay answers out loud. You can interrupt it, ask follow-ups, or tell it to stop.

## How it works

```
Discord voice → wake word (Porcupine) → OpenAI Realtime API → Discord voice
                                              │
                                              ├── game knowledge (Supabase)
                                              └── live web search (Tavily)
```

- **Wake word:** Porcupine runs on the computer hosting the bot. Nothing is sent to OpenAI until someone says the wake word.
- **Conversation:** OpenAI's Realtime API takes in speech and replies in speech. The conversation closes after about 8 seconds of silence.
- **Knowledge:** common game facts are built into the bot's instructions. For anything else it searches its own database, then the web.
- **Corrections:** if you challenge an answer, Relay checks its database. If it was wrong, it saves the correction and uses it next time.

There's more detail in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Setup

You need [Node.js](https://nodejs.org) 22.12 or newer.

### 1. Install

```bash
git clone https://github.com/stilldraining/marathon-voice-bot.git
cd marathon-voice-bot
npm install
cp .env.example .env
```

### 2. Create the Discord bot

1. Make an application at [discord.com/developers](https://discord.com/developers/applications).
2. Under **Bot**, copy the token and turn on **Message Content Intent**. The bot can't log in without it.
3. Under **OAuth2 → URL Generator**, choose the scopes `bot` and `applications.commands`, and the permissions `View Channels`, `Connect` and `Speak`. Open the link it gives you to invite the bot.

### 3. Fill in `.env`

| Setting | Needed? | What it's for |
|---|---|---|
| `DISCORD_BOT_TOKEN` | Yes | Logging in to Discord |
| `DISCORD_CLIENT_ID` | Yes | Your Discord application's ID |
| `PICOVOICE_ACCESS_KEY` | Yes | The wake word, from [Picovoice Console](https://console.picovoice.ai) |
| `OPENAI_API_KEY` | Yes | Conversation and search. OpenAI charges for use |
| `SUPABASE_URL`, `SUPABASE_SECRET_KEY` | No | Searching the game knowledge database, and saving corrections |
| `TAVILY_API_KEY` | No | Live web search |
| `OPENAI_REALTIME_VOICE` | No | Relay's voice, `ash` by default |
| `IDLE_TIMEOUT_MS` | No | How long to wait in silence before closing, in milliseconds |

Without Supabase or Tavily the bot still runs, but it only knows what's built into its instructions.

### 4. Add the wake word

The "Hey Relay" file isn't in this repo, so train your own in [Picovoice Console](https://console.picovoice.ai). Pick the system you'll run the bot on, and save the file in the project folder as `hey-relay.ppn`.

Without that file, the wake word is "porcupine".

### 5. Set up the knowledge database (optional)

1. Create a project at [supabase.com](https://supabase.com).
2. Paste [supabase-setup.sql](supabase-setup.sql) into its SQL editor and run it.
3. Put the project's URL and secret key in `.env`.
4. Fill the database. This uses your OpenAI key:

```bash
npm run scrape           # Marathon wiki
npm run scrape:reddit    # top posts from r/Marathon
npm run scrape:rps       # Rock Paper Shotgun guides
```

There's also `npm run scrape:guide` for marathon-guide.com. It finds very little at the moment, and needs `npx playwright install chromium` first.

### 6. Start it

```bash
npm run dev
```

Join a voice channel, type `/join`, and say the wake word.

## Commands

| In Discord | What it does |
|---|---|
| `/join` | Joins your voice channel |
| `/leave` | Leaves it |
| `/status` | Shows what the bot is doing, response times and usage |
| `/scrape` | Updates the database with recent wiki changes |

| In the terminal | What it does |
|---|---|
| `npm run dev` | Runs the bot and restarts it when the code changes |
| `npm run build`, then `npm start` | Builds and runs the finished version |
| `npm run type-check` | Checks the code for type errors |
| `npm run generate-prompt` | Rebuilds the bot's instructions from the database |

## Project structure

```
src/
├── index.ts                      Starts the bot
├── bot/
│   ├── client.ts                 Discord connection and command handling
│   ├── commands.ts               Slash command list
│   └── voice.ts                  Joining channels, incoming and outgoing audio
├── pipeline/
│   ├── orchestrator.ts           Runs each conversation, from wake word to silence
│   ├── realtime.ts               Connection to OpenAI's Realtime API
│   ├── wake.ts                   Wake word detection
│   └── audio.ts                  Audio conversion and tones
├── knowledge/
│   ├── retriever.ts              Database search and past corrections
│   ├── live-search.ts            Web search
│   ├── system-prompt.ts          The bot's instructions (generated)
│   ├── system-prompt-loader.ts   Loads them, with a short backup version
│   ├── shared.ts                 Code the scrapers share
│   └── *scraper.ts               Wiki, Reddit, Rock Paper Shotgun and guide scrapers
└── utils/                        Settings, logging and usage stats
scripts/                          Scrapers and prompt generator you run by hand
docs/                             Specs, research and build notes
```

[GET-STARTED.md](GET-STARTED.md) and much of `docs/` were written while the bot was being built. Some of it describes an earlier design that used Deepgram and ElevenLabs.

## Licence

[MIT](LICENSE). You can use, change and share the code, as long as you keep the licence notice.

The licence covers this project's own code and docs. The game facts in `src/knowledge/system-prompt.ts` include text collected from the Marathon wiki, Reddit and Rock Paper Shotgun, which belongs to the people who wrote it.
