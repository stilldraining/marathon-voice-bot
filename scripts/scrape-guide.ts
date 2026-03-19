import 'dotenv/config';
import { scrapeGuide } from '../src/knowledge/guide-scraper';
import { loadEnv } from '../src/knowledge/shared';
import { log } from '../src/utils/logger';

async function main() {
  const env = loadEnv();
  log('scrape-guide', 'Starting marathon-guide.com scrape...');
  await scrapeGuide(env);
  log('scrape-guide', 'Scrape complete');
}

main().catch((err) => {
  console.error('Guide scrape failed:', err);
  process.exit(1);
});
