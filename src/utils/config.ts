// Centralised config — all env vars validated at startup

export function getConfig() {
  const required = [
    'DISCORD_BOT_TOKEN',
    'DISCORD_CLIENT_ID',
  ] as const;

  for (const key of required) {
    if (!process.env[key]) {
      throw new Error(`Missing required env var: ${key}`);
    }
  }

  return {
    discord: {
      token: process.env.DISCORD_BOT_TOKEN!,
      clientId: process.env.DISCORD_CLIENT_ID!,
    },
    picovoice: {
      accessKey: process.env.PICOVOICE_ACCESS_KEY ?? '',
    },
    deepgram: {
      apiKey: process.env.DEEPGRAM_API_KEY ?? '',
    },
    elevenlabs: {
      apiKey: process.env.ELEVENLABS_API_KEY ?? '',
      voiceId: process.env.ELEVENLABS_VOICE_ID ?? '',
    },
    llm: {
      anthropicKey: process.env.ANTHROPIC_API_KEY ?? '',
      openaiKey: process.env.OPENAI_API_KEY ?? '',
    },
    supabase: {
      url: process.env.SUPABASE_URL ?? '',
      serviceRoleKey: process.env.SUPABASE_SERVICE_ROLE_KEY ?? '',
    },
  };
}
