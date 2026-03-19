import { chromium, type Page } from 'playwright';
import * as cheerio from 'cheerio';
import { log } from '../utils/logger';
import {
  Chunk, inferType, makeChunks,
  embedChunks, upsertChunks, convertChunksToQA, MIN_CONTENT_LENGTH,
  ScraperEnv, createSupabaseClient,
} from './shared';

const GUIDE_BASE = 'https://marathon-guide.com';

const FACTIONS = ['cyberacme', 'nucaloric', 'traxus', 'mida', 'arachne', 'sekiguchi'];

const STATIC_PAGES: { path: string; title: string }[] = [
  { path: '/weapons', title: 'Weapons Database' },
  { path: '/cores', title: 'Shell Cores' },
  { path: '/implants', title: 'Implants' },
  { path: '/database', title: 'Game Database' },
];

const RATE_LIMIT_MS = 3000;
const PAGE_LOAD_TIMEOUT = 15000;

async function getRenderedHtml(page: Page, url: string): Promise<string | null> {
  try {
    await page.goto(url, { waitUntil: 'networkidle', timeout: PAGE_LOAD_TIMEOUT });
    await page.waitForTimeout(1500);
    return await page.content();
  } catch (err: any) {
    log('guide-scraper', `Failed to load ${url}: ${err.message}`);
    return null;
  }
}

function extractPageContent(html: string, pageTitle: string, url: string): Chunk[] {
  const $ = cheerio.load(html);
  const chunks: Chunk[] = [];

  $('script, style, nav, header, footer, svg, img, button, [class*="nav"], [class*="sidebar"]').remove();

  // Try to find the main content area
  const contentSelectors = ['main', '[class*="content"]', '[class*="page"]', '#__next > div > div'];
  let $content: cheerio.Cheerio<any> | null = null;

  for (const sel of contentSelectors) {
    const found = $(sel);
    if (found.length > 0 && found.text().trim().length > 200) {
      $content = found.first();
      break;
    }
  }

  if (!$content) {
    $content = $('body');
  }

  const type = inferType(pageTitle);
  let currentSection = '';
  let currentTexts: string[] = [];

  function flushSection() {
    const text = currentTexts.join('\n\n').trim();
    if (text.length >= MIN_CONTENT_LENGTH) {
      chunks.push(...makeChunks(text, pageTitle, currentSection, 'marathon-guide', url, type));
    }
    currentTexts = [];
  }

  $content.find('h1, h2, h3, h4, p, ul, ol, table, div[class*="card"], div[class*="item"], div[class*="contract"], div[class*="step"]').each((_i, el) => {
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
    } else if (tag === 'div') {
      const text = $(el).text().trim();
      if (text.length > 30 && text.length < 2000) {
        currentTexts.push(text);
      }
    }
  });

  flushSection();
  return chunks;
}

async function discoverContractPages(page: Page, faction: string): Promise<string[]> {
  const summaryUrl = `${GUIDE_BASE}/factions/${faction}/contracts`;
  const html = await getRenderedHtml(page, summaryUrl);
  if (!html) return [];

  const $ = cheerio.load(html);
  const contractUrls: string[] = [];

  $('a[href*="/contracts/"]').each((_i, el) => {
    const href = $(el).attr('href');
    if (href && href.includes(`/factions/${faction}/contracts/`) && !contractUrls.includes(href)) {
      const fullUrl = href.startsWith('http') ? href : `${GUIDE_BASE}${href}`;
      contractUrls.push(fullUrl);
    }
  });

  return contractUrls;
}

async function discoverRunnerPages(page: Page): Promise<string[]> {
  const html = await getRenderedHtml(page, `${GUIDE_BASE}/runners`);
  if (!html) return [];

  const $ = cheerio.load(html);
  const urls: string[] = [];

  $('a[href*="/runners/"]').each((_i, el) => {
    const href = $(el).attr('href');
    if (href && !urls.includes(href)) {
      const fullUrl = href.startsWith('http') ? href : `${GUIDE_BASE}${href}`;
      urls.push(fullUrl);
    }
  });

  return urls;
}

export async function scrapeGuide(env: ScraperEnv): Promise<void> {
  const supabase = createSupabaseClient(env.supabaseUrl, env.supabaseKey);
  const allChunks: Chunk[] = [];

  log('guide-scraper', 'Launching browser...');
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  });
  const page = await context.newPage();

  try {
    // Scrape static pages
    for (const { path, title } of STATIC_PAGES) {
      const url = `${GUIDE_BASE}${path}`;
      log('guide-scraper', `Scraping: ${title} (${url})`);
      const html = await getRenderedHtml(page, url);
      if (html) {
        const chunks = extractPageContent(html, title, url);
        log('guide-scraper', `  → ${chunks.length} chunks`);
        allChunks.push(...chunks);
      }
      await new Promise(r => setTimeout(r, RATE_LIMIT_MS));
    }

    // Scrape runner pages
    log('guide-scraper', 'Discovering runner pages...');
    const runnerUrls = await discoverRunnerPages(page);
    log('guide-scraper', `Found ${runnerUrls.length} runner pages`);
    await new Promise(r => setTimeout(r, RATE_LIMIT_MS));

    for (const url of runnerUrls) {
      const title = url.split('/').pop()?.replace(/-/g, ' ') ?? 'Runner';
      const capTitle = title.replace(/\b\w/g, c => c.toUpperCase());
      log('guide-scraper', `Scraping runner: ${capTitle}`);
      const html = await getRenderedHtml(page, url);
      if (html) {
        const chunks = extractPageContent(html, capTitle, url);
        log('guide-scraper', `  → ${chunks.length} chunks`);
        allChunks.push(...chunks);
      }
      await new Promise(r => setTimeout(r, RATE_LIMIT_MS));
    }

    // Scrape faction contracts
    for (const faction of FACTIONS) {
      log('guide-scraper', `Discovering ${faction} contracts...`);
      const contractUrls = await discoverContractPages(page, faction);
      log('guide-scraper', `Found ${contractUrls.length} ${faction} contract pages`);
      await new Promise(r => setTimeout(r, RATE_LIMIT_MS));

      for (const url of contractUrls) {
        const slug = url.split('/').pop()?.replace(/-/g, ' ') ?? 'Contract';
        const capSlug = slug.replace(/\b\w/g, c => c.toUpperCase());
        const title = `${faction.charAt(0).toUpperCase() + faction.slice(1)} — ${capSlug}`;
        log('guide-scraper', `Scraping contract: ${title}`);
        const html = await getRenderedHtml(page, url);
        if (html) {
          const chunks = extractPageContent(html, title, url);
          log('guide-scraper', `  → ${chunks.length} chunks`);
          allChunks.push(...chunks);
        }
        await new Promise(r => setTimeout(r, RATE_LIMIT_MS));
      }
    }
  } finally {
    await browser.close();
  }

  log('guide-scraper', `Total: ${allChunks.length} chunks`);

  if (allChunks.length === 0) {
    log('guide-scraper', 'No chunks to embed');
    return;
  }

  log('guide-scraper', 'Converting chunks to Q&A format...');
  const qaChunks = await convertChunksToQA(allChunks, env.openaiApiKey);

  log('guide-scraper', 'Embedding chunks...');
  const embedded = await embedChunks(qaChunks, env.openaiApiKey);

  log('guide-scraper', 'Upserting to Supabase...');
  const upserted = await upsertChunks(supabase, embedded);

  log('guide-scraper', `Done: ${upserted} chunks upserted`);
}
