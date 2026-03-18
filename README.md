# Marathon Voice Bot

Discord voice bot that answers Marathon game questions in real-time.

Say the wake word → ask your question → get a spoken answer — all while in-game.

## Quick Start

See [GET-STARTED.md](GET-STARTED.md) for full setup instructions.

## Architecture

```
Discord Voice → Porcupine (wake) → Deepgram (STT) → LLM + RAG → ElevenLabs (TTS) → Discord Voice
```

## Development

```bash
npm run dev      # Start with hot reload
npm run build    # Compile TypeScript
npm start        # Run compiled output
npm run lint     # ESLint
```

## Project Structure

```
src/
├── index.ts              # Entry point
├── bot/
│   ├── client.ts         # Discord client setup
│   ├── voice.ts          # Voice channel join/leave
│   └── commands.ts       # Slash command registration
├── pipeline/
│   ├── wake.ts           # Porcupine wake word detection
│   ├── stt.ts            # Deepgram streaming STT
│   ├── llm.ts            # LLM response generation
│   └── tts.ts            # ElevenLabs streaming TTS
├── knowledge/
│   └── retriever.ts      # RAG retrieval from pgvector
└── utils/
    ├── config.ts         # Environment config
    └── logger.ts         # Logging + timing
```
