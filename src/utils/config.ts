export type VadType = 'semantic_vad' | 'server_vad';
export type VadEagerness = 'low' | 'medium' | 'high' | 'auto';

export interface Config {
  discord: {
    token: string;
    clientId: string;
  };
  picovoice: {
    accessKey: string;
  };
  openai: {
    apiKey: string;
    realtimeVoice: string;
  };
  supabase: {
    url: string;
    secretKey: string;
  };
  tavily: {
    apiKey: string;
  };
  idle: {
    timeoutMs: number;
  };
  vad: {
    type: VadType;
    eagerness: VadEagerness;
  };
}

export function getConfig(): Config {
  const required = [
    'DISCORD_BOT_TOKEN',
    'DISCORD_CLIENT_ID',
    'PICOVOICE_ACCESS_KEY',
    'OPENAI_API_KEY',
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
      accessKey: process.env.PICOVOICE_ACCESS_KEY!,
    },
    openai: {
      apiKey: process.env.OPENAI_API_KEY!,
      realtimeVoice: process.env.OPENAI_REALTIME_VOICE ?? 'ash',
    },
    supabase: {
      url: process.env.SUPABASE_URL ?? '',
      secretKey: process.env.SUPABASE_SECRET_KEY ?? '',
    },
    tavily: {
      apiKey: process.env.TAVILY_API_KEY ?? '',
    },
    idle: {
      timeoutMs: parseInt(process.env.IDLE_TIMEOUT_MS ?? '3000', 10),
    },
    vad: {
      type: (process.env.VAD_TYPE ?? 'server_vad') as VadType,
      eagerness: (process.env.VAD_EAGERNESS ?? 'medium') as VadEagerness,
    },
  };
}
