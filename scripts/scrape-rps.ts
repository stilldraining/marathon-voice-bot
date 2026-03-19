import 'dotenv/config';
import { scrapeRPS } from '../src/knowledge/rps-scraper';
import { loadEnv } from '../src/knowledge/shared';
import { log } from '../src/utils/logger';

async function main() {
  const env = loadEnv();
  log('scrape-rps', 'Starting RPS article scrape...');
  await scrapeRPS(env);
  log('scrape-rps', 'Scrape complete');
}

main().catch((err) => {
  console.error('RPS scrape failed:', err);
  process.exit(1);
});
