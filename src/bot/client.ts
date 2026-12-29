import { Client, GatewayIntentBits, ChatInputCommandInteraction, GuildMember, MessageFlags } from 'discord.js';

import { registerCommands } from './commands';
import { VoiceManager } from './voice';
import { log, getLatencyStats, getUptime } from '../utils/logger';
import { getUsageSummary } from '../utils/usage';
import { scrapeAndEmbed } from '../knowledge/scraper';
import type { Config } from '../utils/config';

const voiceManagers = new Map<string, VoiceManager>();

export async function createBot(config: Config, keywordPath: string): Promise<Client> {
  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildVoiceStates,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
    ],
  });

  client.once('ready', async () => {
    log('bot', `Logged in as ${client.user?.tag}`);
    await registerCommands(config.discord.clientId, config.discord.token);
  });

  client.on('interactionCreate', async (interaction) => {
    if (!interaction.isChatInputCommand()) return;

    const guildId = interaction.guildId;
    if (!guildId) {
      await interaction.reply({ content: 'This command can only be used in a server.', flags: MessageFlags.Ephemeral });
      return;
    }

    try {
      switch (interaction.commandName) {
        case 'join':
          await handleJoin(interaction, config, keywordPath);
          break;
        case 'leave':
          await handleLeave(interaction);
          break;
        case 'status':
          await handleStatus(interaction);
          break;
        case 'scrape':
          await handleScrape(interaction, config);
          break;
        default:
          await interaction.reply({ content: 'Unknown command.', flags: MessageFlags.Ephemeral });
      }
    } catch (err) {
      log('bot', `Command error: ${err}`, 'error');
      const msg = err instanceof Error ? err.message : 'Something went wrong.';
      if (interaction.replied || interaction.deferred) {
        await interaction.followUp({ content: msg, flags: MessageFlags.Ephemeral }).catch(() => {});
      } else {
        await interaction.reply({ content: msg, flags: MessageFlags.Ephemeral }).catch(() => {});
      }
    }
  });

  client.on('voiceStateUpdate', (oldState, newState) => {
    const guildId = oldState.guild.id;
    const vm = voiceManagers.get(guildId);
    if (!vm) return;

    // Bot was disconnected — clean up everything
    if (oldState.member?.id === client.user?.id && oldState.channelId && !newState.channelId) {
      log('bot', 'Bot was disconnected from voice channel');
      vm.leave();
      voiceManagers.delete(guildId);
      return;
    }

    // User left the voice channel — clean up their pipeline
    if (oldState.channelId && !newState.channelId && oldState.member) {
      vm.removeUser(oldState.member.id);
    }
  });

  return client;
}

async function handleJoin(
  interaction: ChatInputCommandInteraction,
  config: Config,
  keywordPath: string,
): Promise<void> {
  const member = interaction.member as GuildMember;
  const channel = member.voice.channel;

  if (!channel) {
    await interaction.reply({ content: 'Join a voice channel first.', flags: MessageFlags.Ephemeral });
    return;
  }

  const guildId = interaction.guildId!;

  if (voiceManagers.has(guildId)) {
    await interaction.reply({ content: "I'm already in a voice channel. Use `/leave` first.", flags: MessageFlags.Ephemeral });
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const vm = new VoiceManager(config, keywordPath);
  await vm.join(channel);
  voiceManagers.set(guildId, vm);

  await interaction.editReply(`Joined **${channel.name}**. Say "Hey Relay" to ask a question.`);
}

async function handleLeave(interaction: ChatInputCommandInteraction): Promise<void> {
  const guildId = interaction.guildId!;
  const vm = voiceManagers.get(guildId);

  if (!vm || !vm.isConnected) {
    await interaction.reply({ content: "I'm not in a voice channel.", flags: MessageFlags.Ephemeral });
    return;
  }

  vm.leave();
  voiceManagers.delete(guildId);
    await interaction.reply({ content: 'Left the voice channel.', flags: MessageFlags.Ephemeral });
}

async function handleStatus(interaction: ChatInputCommandInteraction): Promise<void> {
  const guildId = interaction.guildId!;
  const vm = voiceManagers.get(guildId);
  const uptime = getUptime();
  const latency = getLatencyStats();

  const lines: string[] = [];
  lines.push(`**Relay Status**`);
  lines.push(`Uptime: ${uptime.formatted}`);

  if (vm && vm.isConnected) {
    const stats = vm.getStats();
    lines.push(`State: \`${stats.state}\``);
    lines.push(`Queue: ${stats.queueDepth}`);
    if (stats.activeUserId) {
      lines.push(`Active user: <@${stats.activeUserId}>`);
    }
    if (stats.sessionConnected) {
      lines.push(`Session: connected (${stats.tokenUsage} tokens used)`);
    }
  } else {
    lines.push(`State: \`not in channel\``);
  }

  if (latency.count > 0) {
    lines.push('');
    lines.push(`**Latency** (${latency.count} samples)`);
    lines.push(`Avg: ${latency.avg}ms · P50: ${latency.p50}ms · P95: ${latency.p95}ms`);
    lines.push(`Min: ${latency.min}ms · Max: ${latency.max}ms`);
  }

  const usage = getUsageSummary();
  if (usage.totalQueries > 0) {
    lines.push('');
    lines.push(`**Usage** (${usage.totalQueries} queries, ${usage.uniqueUsers} users)`);
    lines.push(`Tokens: ${usage.totalTokens} total (avg ${usage.avgTokensPerQuery}/query)`);
    if (Object.keys(usage.toolCallBreakdown).length > 0) {
      const tools = Object.entries(usage.toolCallBreakdown)
        .map(([name, count]) => `${name}: ${count}`)
        .join(', ');
      lines.push(`Tools: ${tools}`);
    }
    if (usage.rateLimitedCount > 0) {
      lines.push(`Rate limited: ${usage.rateLimitedCount} queries`);
    }
  }

  await interaction.reply({ content: lines.join('\n'), flags: MessageFlags.Ephemeral });
}

async function handleScrape(
  interaction: ChatInputCommandInteraction,
  config: Config,
): Promise<void> {
  if (!config.supabase.url || !config.supabase.secretKey) {
    await interaction.reply({ content: 'Knowledge base not configured (missing Supabase credentials).', flags: MessageFlags.Ephemeral });
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  log('bot', `Knowledge refresh triggered by ${interaction.user.tag}`);

  try {
    await scrapeAndEmbed({
      openaiApiKey: config.openai.apiKey,
      supabaseUrl: config.supabase.url,
      supabaseKey: config.supabase.secretKey,
      incremental: true,
    });
    await interaction.editReply('Knowledge base refreshed (incremental scrape complete).');
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log('bot', `Scrape failed: ${msg}`, 'error');
    await interaction.editReply(`Scrape failed: ${msg}`);
  }
}
