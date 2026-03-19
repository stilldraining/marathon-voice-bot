import * as cheerio from 'cheerio';
import { log } from '../utils/logger';
import {
  Chunk, inferType, inferStability, contentHash,
  makeChunks, embedChunks, upsertChunks, convertChunksToQA,
  MIN_CONTENT_LENGTH, ScraperEnv, createSupabaseClient,
} from './shared';

const RPS_BASE = 'https://www.rockpapershotgun.com';

export const RPS_ARTICLES: { url: string; title: string }[] = [
  { url: '/marathon-quests-priority-contracts-list', title: 'Marathon Priority Contracts List' },
  { url: '/marathon-best-guns-tier-list', title: 'Marathon Best Guns Tier List' },
  { url: '/marathon-best-runner-shells-tier-list', title: 'Marathon Best Runner Shells Tier List' },
  { url: '/marathon-tips-for-beginners', title: 'Marathon Tips for Beginners' },
  { url: '/marathon-how-to-get-credits-fast', title: 'Marathon How To Get Credits Fast' },
  { url: '/marathon-guns-list', title: 'Marathon All 28 Guns List' },
  { url: '/marathon-best-cores', title: 'Marathon Best Cores' },
  { url: '/marathon-best-upgrades', title: 'Marathon Best Upgrades' },
  { url: '/marathon-data-reconstruction-quest-walkthrough', title: 'Marathon Data Reconstruction Walkthrough' },
];

const RATE_LIMIT_MS = 2000;

async function fetchArticle(url: string): Promise<string | null> {
  const fullUrl = url.startsWith('http') ? url : `${RPS_BASE}${url}`;
  try {
    const res = await fetch(fullUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml',
      },
    });
    if (!res.ok) {
      log('rps-scraper', `Failed to fetch ${fullUrl}: ${res.status}`);
      return null;
    }
    return await res.text();
  } catch (err: any) {
    log('rps-scraper', `Fetch error for ${fullUrl}: ${err.message}`);
    return null;
  }
}

function extractArticleContent(html: string, articleTitle: string): Chunk[] {
  const $ = cheerio.load(html);
  const chunks: Chunk[] = [];

  // Remove noise
  $('script, style, nav, header, footer, .advert, .ad, .sidebar, .social-share, .newsletter, .related-articles, .comments').remove();
  $('[class*="advert"], [class*="newsletter"], [class*="social"], [id*="sidebar"]').remove();

  // Try common article body selectors
  const bodySelectors = [
    'article .article_body_content',
    'article .entry-content',
    'article .article-body',
    '.article_body_content',
    'article',
    '.entry-content',
    'main',
  ];

  let $body: cheerio.Cheerio<any> | null = null;
  for (const sel of bodySelectors) {
    const found = $(sel);
    if (found.length > 0 && found.text().trim().length > 200) {
      $body = found.first();
      break;
    }
  }

  if (!$body) {
    log('rps-scraper', `Could not find article body for: ${articleTitle}`);
    return [];
  }

  const url = `${RPS_BASE}/marathon-${articleTitle.toLowerCase().replace(/\s+/g, '-')}`;
  const type = inferType(articleTitle);
  let currentSection = '';
  let currentTexts: string[] = [];

  function flushSection() {
    const text = currentTexts.join('\n\n').trim();
    if (text.length >= MIN_CONTENT_LENGTH) {
      chunks.push(...makeChunks(text, articleTitle, currentSection, 'rockpapershotgun', url, type));
    }
    currentTexts = [];
  }

  $body.children().each((_i, el) => {
    const tag = (el as any).tagName?.toLowerCase();
    if (!tag) return;

    if (['h1', 'h2', 'h3', 'h4'].includes(tag)) {
      flushSection();
      currentSection = $(el).text().trim();
      return;
    }

    if (tag === 'p') {
      const text = $(el).text().trim();
      if (text.length > 15) currentTexts.push(text);
    } else if (tag === 'ul' || tag === 'ol') {
      const items: string[] = [];
      $(el).find('> li').each((_j, li) => {
        const text = $(li).text().trim();
        if (text.length > 5) items.push(`- ${text}`);
      });
      if (items.length > 0) currentTexts.push(items.join('\n'));
    } else if (tag === 'table') {
      const rows: string[] = [];
      $(el).find('tr').each((_j, tr) => {
        const cells: string[] = [];
        $(tr).find('th, td').each((_k, cell) => {
          const t = $(cell).text().trim();
          if (t) cells.push(t);
        });
        if (cells.length > 0) rows.push(cells.join(' | '));
      });
      if (rows.length > 1) currentTexts.push(rows.join('\n'));
    } else if (tag === 'div' || tag === 'section') {
      const text = $(el).text().trim();
      if (text.length > 50) currentTexts.push(text);
    }
  });

  flushSection();
  return chunks;
}

export async function scrapeRPS(env: ScraperEnv, articles?: { url: string; title: string }[]): Promise<void> {
  const targetArticles = articles ?? RPS_ARTICLES;
  const supabase = createSupabaseClient(env.supabaseUrl, env.supabaseKey);
  const allChunks: Chunk[] = [];

  log('rps-scraper', `Scraping ${targetArticles.length} RPS articles...`);

  for (const article of targetArticles) {
    const html = await fetchArticle(article.url);
    if (!html) continue;

    const chunks = extractArticleContent(html, article.title);
    log('rps-scraper', `${article.title}: ${chunks.length} chunks`);
    allChunks.push(...chunks);

    await new Promise(r => setTimeout(r, RATE_LIMIT_MS));
  }

  log('rps-scraper', `Total: ${allChunks.length} chunks from ${targetArticles.length} articles`);

  if (allChunks.length === 0) {
    log('rps-scraper', 'No chunks to embed');
    return;
  }

  log('rps-scraper', 'Converting chunks to Q&A format...');
  const qaChunks = await convertChunksToQA(allChunks, env.openaiApiKey);

  log('rps-scraper', 'Embedding chunks...');
  const embedded = await embedChunks(qaChunks, env.openaiApiKey);

  log('rps-scraper', 'Upserting to Supabase...');
  const upserted = await upsertChunks(supabase, embedded);

  log('rps-scraper', `Done: ${upserted} chunks upserted`);
}
