import { REST, Routes, SlashCommandBuilder } from 'discord.js';
import { log } from '../utils/logger';

const commands = [
  new SlashCommandBuilder()
    .setName('join')
    .setDescription('Join your current voice channel'),
  new SlashCommandBuilder()
    .setName('leave')
    .setDescription('Leave the voice channel'),
  new SlashCommandBuilder()
    .setName('status')
    .setDescription('Show bot status, queue depth, uptime, and latency'),
  new SlashCommandBuilder()
    .setName('scrape')
    .setDescription('Refresh the knowledge base from wiki sources (incremental)'),
];

export async function registerCommands(clientId: string, token: string): Promise<void> {
  const rest = new REST({ version: '10' }).setToken(token);

  try {
    await rest.put(Routes.applicationCommands(clientId), {
      body: commands.map((c) => c.toJSON()),
    });
    log('bot', 'Slash commands registered');
  } catch (err) {
    log('bot', `Failed to register slash commands: ${err}`, 'error');
    throw err;
  }
}
