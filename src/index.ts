import { config } from 'dotenv';
config();

import path from 'path';
import fs from 'fs';

import { getConfig } from './utils/config';
import { createBot } from './bot/client';
import { log } from './utils/logger';
import { BuiltinKeyword } from '@picovoice/porcupine-node';

async function main() {
  log('boot', 'Starting Marathon Voice Bot...');

  const appConfig = getConfig();

  const ppnCandidates = [
    'Hey-Relay_en_windows_v4_0_0.ppn',
    'hey-relay.ppn',
  ];
  let keywordPath: string = BuiltinKeyword.PORCUPINE;
  for (const name of ppnCandidates) {
    const fullPath = path.resolve(process.cwd(), name);
    if (fs.existsSync(fullPath)) {
      keywordPath = fullPath;
      log('boot', `Using custom wake word: ${name}`);
      break;
    }
  }
  if (keywordPath === BuiltinKeyword.PORCUPINE) {
    log('boot', 'No custom .ppn file found — using built-in keyword "porcupine" for testing');
  }

  const bot = await createBot(appConfig, keywordPath);
  await bot.login(appConfig.discord.token);

  log('boot', 'Bot is online.');
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});

process.on('unhandledRejection', (err) => {
  console.error('Unhandled rejection:', err);
  process.exit(1);
});

process.on('uncaughtException', (err) => {
  console.error('Uncaught exception:', err);
  process.exit(1);
});
