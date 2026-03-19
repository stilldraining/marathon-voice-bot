import 'dotenv/config';
import { scrapeReddit } from '../src/knowledge/reddit-scraper';
import { loadEnv } from '../src/knowledge/shared';
import { log } from '../src/utils/logger';

async function main() {
  const env = loadEnv();

  const recent = process.argv.includes('--recent');
  const maxPosts = process.argv.includes('--limit')
    ? parseInt(process.argv[process.argv.indexOf('--limit') + 1], 10)
    : undefined;

  const mode = recent ? 'recent (past week)' : 'full (all time + month)';
  log('scrape-reddit', `Starting Reddit scrape (${mode})...`);

  await scrapeReddit(env, { recent, maxPosts });
  log('scrape-reddit', 'Scrape complete');
}

main().catch((err) => {
  console.error('Reddit scrape failed:', err);
  process.exit(1);
});
