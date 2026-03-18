import 'dotenv/config';
import { scrapeAndEmbed } from '../src/knowledge/scraper';
import { log } from '../src/utils/logger';

async function main() {
  const openaiApiKey = process.env.OPENAI_API_KEY;
  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseKey = process.env.SUPABASE_SECRET_KEY;

  if (!openaiApiKey) {
    console.error('Missing OPENAI_API_KEY');
    process.exit(1);
  }
  if (!supabaseUrl || !supabaseKey) {
    console.error('Missing SUPABASE_URL or SUPABASE_SECRET_KEY');
    process.exit(1);
  }

  const maxPages = process.argv.includes('--limit')
    ? parseInt(process.argv[process.argv.indexOf('--limit') + 1], 10)
    : undefined;

  const incremental = process.argv.includes('--incremental');

  const mode = incremental ? 'incremental' : 'full';
  log('scrape', `Starting wiki scrape (${mode}${maxPages ? `, limit: ${maxPages} pages` : ''})...`);

  await scrapeAndEmbed({
    openaiApiKey,
    supabaseUrl,
    supabaseKey,
    maxPages,
    incremental,
  });

  log('scrape', 'Scrape complete');
}

main().catch((err) => {
  console.error('Scrape failed:', err);
  process.exit(1);
});
