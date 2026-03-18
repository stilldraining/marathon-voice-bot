import { config } from 'dotenv';
config();

import { createBot } from './bot/client';

async function main() {
  console.log('Starting Marathon Voice Bot...');

  const bot = await createBot();
  await bot.login(process.env.DISCORD_BOT_TOKEN!);

  console.log('Bot is online.');
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
