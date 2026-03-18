import { Client, GatewayIntentBits } from 'discord.js';

export async function createBot(): Promise<Client> {
  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildVoiceStates,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
    ],
  });

  client.once('ready', () => {
    console.log(`Logged in as ${client.user?.tag}`);
  });

  // TODO: Register slash commands
  // TODO: Handle voice state updates

  return client;
}
