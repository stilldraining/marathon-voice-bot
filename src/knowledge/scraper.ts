import * as cheerio from 'cheerio';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { createHash } from 'crypto';
import { log } from '../utils/logger';
import { convertChunksToQA } from './shared';

const EMBEDDING_MODEL = 'text-embedding-3-small';
const EMBEDDING_DIMENSIONS = 1536;
const MAX_TOKENS_PER_CHUNK = 500;
const OVERLAP_TOKENS = 100;
const MIN_CONTENT_LENGTH = 100;
const EMBED_BATCH_SIZE = 50;
const CONCURRENT_PAGES = 5;
const RATE_LIMIT_MS = 300;

interface WikiSource {
  domain: string;
  name: string;
}

export const WIKI_SOURCES: WikiSource[] = [
  { domain: 'marathonthegame.fandom.com', name: 'fandom' },
];

interface ParsedSection {
  title: string;
  level: number;
  text: string;
  infobox?: Record<string, string>;
}

export interface Chunk {
  content: string;
  metadata: {
    source: string;
    title: string;
    section: string;
    url: string;
    revision_id: number | null;
    type: string;
    stability: 'stable' | 'dynamic';
    content_hash: string;
  };
}

function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

function contentHash(content: string): string {
  return createHash('sha256').update(content).digest('hex').slice(0, 16);
}

function inferType(title: string): string {
  const lower = title.toLowerCase();
  if (/weapon|gun|rifle|shotgun|pistol|smg|sniper|ammo|scar|hmg|hpr|lmg|dmr|marksman|assault|sidearm|repeater|demolition|auto shotgun/.test(lower)) return 'weapon';
  if (/runner|shell|character|class|assassin|destroyer|vandal|triage|recon|thief|rook|shadow agent|combat specialist|combat anarchist|field medic|intel specialist|covert acquisitions|scavenger/.test(lower)) return 'runner';
  if (/map|zone|area|location|region|quarantine|greenhouse|cryo|station|archive/.test(lower)) return 'map';
  if (/quest|contract|mission|objective/.test(lower)) return 'quest';
  if (/lore|story|faction|history|cybercme|sekiguchi|nucaloric|uesc/.test(lower)) return 'lore';
  if (/implant|core|mod|perk|mechanic|system|gameplay|extract|loadout|salvage|datacard/.test(lower)) return 'mechanic';
  return 'general';
}

function inferStability(title: string, type: string): 'stable' | 'dynamic' {
  if (/patch|update|nerf|buff|meta|balance|tier|changelog/.test(title.toLowerCase())) return 'dynamic';
  if (['lore', 'map', 'quest'].includes(type)) return 'stable';
  return 'stable';
}

// --- MediaWiki API helpers ---

export async function fetchAllPageTitles(domain: string): Promise<string[]> {
  const titles: string[] = [];
  let continueToken: string | null = null;
  const apiUrl = `https://${domain}/api.php`;

  do {
    const params = new URLSearchParams({
      action: 'query',
      list: 'allpages',
      aplimit: '500',
      format: 'json',
    });
    if (continueToken) params.set('apcontinue', continueToken);

    const res = await fetch(`${apiUrl}?${params}`);
    const data = await res.json();

    if (data.query?.allpages) {
      for (const page of data.query.allpages) {
        titles.push(page.title);
      }
    }
    continueToken = data.continue?.apcontinue ?? null;
  } while (continueToken);

  return titles;
}

async function fetchRenderedPage(domain: string, title: string): Promise<{ html: string; revid: number | null } | null> {
  const apiUrl = `https://${domain}/api.php`;
  const params = new URLSearchParams({
    action: 'parse',
    page: title,
    prop: 'text|revid|categories',
    disablelimitreport: '1',
    format: 'json',
  });

  try {
    const res = await fetch(`${apiUrl}?${params}`);
    if (!res.ok) return null;
    const data = await res.json();
    if (data.error) return null;

    return {
      html: data.parse?.text?.['*'] ?? '',
      revid: data.parse?.revid ?? null,
    };
  } catch {
    return null;
  }
}

export async function fetchRecentChanges(domain: string, since: Date): Promise<{ title: string; revid: number }[]> {
  const apiUrl = `https://${domain}/api.php`;
  const params = new URLSearchParams({
    action: 'query',
    list: 'recentchanges',
    rctype: 'edit|new',
    rcprop: 'title|ids',
    rclimit: '500',
    rcend: since.toISOString(),
    format: 'json',
  });

  const res = await fetch(`${apiUrl}?${params}`);
  const data = await res.json();

  const seen = new Set<string>();
  return (data.query?.recentchanges ?? [])
    .filter((rc: any) => {
      if (seen.has(rc.title)) return false;
      seen.add(rc.title);
      return true;
    })
    .map((rc: any) => ({ title: rc.title, revid: rc.revid }));
}

// --- HTML extraction with Cheerio ---

function extractSections(html: string): ParsedSection[] {
  const $ = cheerio.load(html);

  // Remove noise elements
  $('table.navbox, .toc, .mw-editsection, .tabber__header, .mw-empty-elt').remove();
  $('script, style, .noprint, .navbox-container, .reference, sup.reference').remove();
  $('.mw-parser-output > .mbox-small, .ambox, .tmbox').remove();

  const sections: ParsedSection[] = [];
  let currentTitle = '';
  let currentLevel = 0;
  let currentTexts: string[] = [];
  let currentInfobox: Record<string, string> | undefined;

  function flushSection() {
    const text = currentTexts.join('\n\n').trim();
    if (text.length >= MIN_CONTENT_LENGTH) {
      sections.push({
        title: currentTitle,
        level: currentLevel,
        text,
        infobox: currentInfobox,
      });
    }
    currentTexts = [];
    currentInfobox = undefined;
  }

  // Extract infobox data if present
  $('table.infobox, .pi-data, aside.portable-infobox').each((_i, el) => {
    const pairs: Record<string, string> = {};
    $(el).find('tr, .pi-data').each((_j, row) => {
      const key = $(row).find('th, .pi-data-label').text().trim();
      const val = $(row).find('td, .pi-data-value').text().trim();
      if (key && val && key.length < 50) {
        pairs[key] = val;
      }
    });
    if (Object.keys(pairs).length > 0) {
      currentInfobox = pairs;
    }
  });

  // Walk through content elements
  const contentEl = $('.mw-parser-output');
  contentEl.children().each((_i, el) => {
    const tag = (el as any).tagName?.toLowerCase();
    if (!tag) return;

    if (tag === 'h2' || tag === 'h3' || tag === 'h4') {
      flushSection();
      currentTitle = $(el).text().replace(/\[edit\]/g, '').trim();
      currentLevel = parseInt(tag.charAt(1), 10);
      return;
    }

    if (/references|external links|see also|notes|sources|gallery|navigation/i.test(currentTitle)) {
      return;
    }

    if (tag === 'p') {
      const text = $(el).text().trim();
      if (text.length > 10) currentTexts.push(text);
    } else if (tag === 'ul' || tag === 'ol') {
      const items: string[] = [];
      $(el).find('> li').each((_j, li) => {
        const text = $(li).text().trim();
        if (text.length > 5) items.push(`- ${text}`);
      });
      if (items.length > 0) currentTexts.push(items.join('\n'));
    } else if (tag === 'dl') {
      $(el).find('dd').each((_j, dd) => {
        const text = $(dd).text().trim();
        if (text.length > 10) currentTexts.push(text);
      });
    } else if (tag === 'table' && !$(el).hasClass('navbox') && !$(el).hasClass('infobox')) {
      const rows: string[] = [];
      $(el).find('tr').each((_j, tr) => {
        const cells: string[] = [];
        $(tr).find('th, td').each((_k, cell) => {
          const t = $(cell).text().trim();
          if (t) cells.push(t);
        });
        if (cells.length === 0) return;
        const joined = cells.join(' | ');
        const lower = joined.toLowerCase();
        if (lower === 'example' || cells.every(c => c.toLowerCase() === 'example' || c === '-' || c === '')) return;
        rows.push(joined);
      });
      if (rows.length > 1) currentTexts.push(rows.join('\n'));
    } else if (tag === 'div') {
      // Tabber content — extract all tab panes
      if ($(el).hasClass('tabber') || $(el).find('.tabber__panel').length > 0) {
        $(el).find('.tabber__panel, .wds-tab__content').each((_j, panel) => {
          const text = $(panel).text().trim();
          if (text.length > 20) currentTexts.push(text);
        });
      } else {
        const text = $(el).text().trim();
        if (text.length > 30 && !$(el).hasClass('navbox-container')) {
          currentTexts.push(text);
        }
      }
    }
  });

  flushSection();
  return sections;
}

// --- Chunking ---

function splitWithOverlap(text: string, maxTokens: number, overlapTokens: number): string[] {
  const words = text.split(/\s+/);
  const chunks: string[] = [];
  const chunkWordCount = maxTokens * 4;
  const overlapWordCount = overlapTokens * 4;
  let start = 0;

  while (start < words.length) {
    const end = Math.min(start + chunkWordCount, words.length);
    chunks.push(words.slice(start, end).join(' '));
    if (end >= words.length) break;
    start = end - overlapWordCount;
  }

  return chunks.filter(c => c.length >= MIN_CONTENT_LENGTH);
}

function chunkPage(
  sections: ParsedSection[],
  title: string,
  source: WikiSource,
  revisionId: number | null,
): Chunk[] {
  const chunks: Chunk[] = [];
  const type = inferType(title);
  const stability = inferStability(title, type);
  const url = `https://${source.domain}/wiki/${encodeURIComponent(title.replace(/ /g, '_'))}`;

  // Emit infobox as a structured chunk
  const infobox = sections.find(s => s.infobox);
  if (infobox?.infobox && Object.keys(infobox.infobox).length >= 2) {
    const infoboxText = `${title} — Stats\n\n` +
      Object.entries(infobox.infobox).map(([k, v]) => `${k}: ${v}`).join('\n');
    if (infoboxText.length >= MIN_CONTENT_LENGTH) {
      chunks.push({
        content: infoboxText,
        metadata: {
          source: source.name, title, section: 'Stats', url,
          revision_id: revisionId, type, stability,
          content_hash: contentHash(infoboxText),
        },
      });
    }
  }

  // Merge short adjacent sections, split long ones
  let pendingText = '';
  let pendingSection = '';

  function flushPending() {
    if (pendingText.length < MIN_CONTENT_LENGTH) return;
    const header = pendingSection ? `${title} — ${pendingSection}` : title;

    if (estimateTokens(pendingText) <= MAX_TOKENS_PER_CHUNK) {
      const content = `${header}\n\n${pendingText}`;
      chunks.push({
        content,
        metadata: {
          source: source.name, title, section: pendingSection, url,
          revision_id: revisionId, type, stability,
          content_hash: contentHash(content),
        },
      });
    } else {
      const splits = splitWithOverlap(pendingText, MAX_TOKENS_PER_CHUNK, OVERLAP_TOKENS);
      for (let i = 0; i < splits.length; i++) {
        const label = splits.length > 1 ? `${header} (part ${i + 1})` : header;
        const content = `${label}\n\n${splits[i]}`;
        chunks.push({
          content,
          metadata: {
            source: source.name, title, section: pendingSection, url,
            revision_id: revisionId, type, stability,
            content_hash: contentHash(content),
          },
        });
      }
    }
    pendingText = '';
    pendingSection = '';
  }

  for (const section of sections) {
    const tokens = estimateTokens(section.text);

    if (tokens < 100 && pendingText.length > 0) {
      pendingText += '\n\n' + section.text;
      continue;
    }

    if (pendingText.length > 0) {
      flushPending();
    }

    pendingText = section.text;
    pendingSection = section.title;
  }

  flushPending();
  return chunks;
}

// --- Embedding ---

async function embedChunks(chunks: Chunk[], apiKey: string): Promise<{ chunk: Chunk; embedding: number[] }[]> {
  const results: { chunk: Chunk; embedding: number[] }[] = [];

  for (let i = 0; i < chunks.length; i += EMBED_BATCH_SIZE) {
    const batch = chunks.slice(i, i + EMBED_BATCH_SIZE);
    const inputs = batch.map(c => c.content);

    const res = await fetch('https://api.openai.com/v1/embeddings', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: EMBEDDING_MODEL,
        input: inputs,
        dimensions: EMBEDDING_DIMENSIONS,
      }),
    });

    if (!res.ok) {
      const err = await res.text();
      throw new Error(`Embedding API error: ${res.status} ${err}`);
    }

    const data = await res.json();
    for (let j = 0; j < batch.length; j++) {
      results.push({ chunk: batch[j], embedding: data.data[j].embedding });
    }

    log('scraper', `Embedded ${Math.min(i + EMBED_BATCH_SIZE, chunks.length)}/${chunks.length} chunks`);
  }

  return results;
}

// --- Upsert ---

async function upsertChunks(
  supabase: SupabaseClient,
  embedded: { chunk: Chunk; embedding: number[] }[],
): Promise<number> {
  let upserted = 0;

  for (const { chunk, embedding } of embedded) {
    const { data: existing } = await supabase
      .from('wiki_chunks')
      .select('id')
      .eq('metadata->>content_hash', chunk.metadata.content_hash)
      .limit(1);

    if (existing && existing.length > 0) continue;

    await supabase
      .from('wiki_chunks')
      .delete()
      .eq('metadata->>source', chunk.metadata.source)
      .eq('metadata->>title', chunk.metadata.title)
      .eq('metadata->>section', chunk.metadata.section);

    const { error } = await supabase
      .from('wiki_chunks')
      .insert({
        content: chunk.content,
        embedding: JSON.stringify(embedding),
        metadata: chunk.metadata,
      });

    if (error) {
      log('scraper', `Upsert error: ${error.message}`);
    } else {
      upserted++;
    }
  }

  return upserted;
}

// --- Main exports ---

export interface ScrapeOptions {
  openaiApiKey: string;
  supabaseUrl: string;
  supabaseKey: string;
  sources?: WikiSource[];
  maxPages?: number;
  incremental?: boolean;
}

export async function scrapeAndEmbed(options: ScrapeOptions): Promise<void> {
  const {
    openaiApiKey,
    supabaseUrl,
    supabaseKey,
    sources = WIKI_SOURCES,
    maxPages,
    incremental = false,
  } = options;

  const supabase = createClient(supabaseUrl, supabaseKey);

  for (const source of sources) {
    log('scraper', `Scraping ${source.name} (${source.domain})...`);

    let pagesToProcess: { title: string }[];

    if (incremental) {
      const since = new Date(Date.now() - 2 * 60 * 60 * 1000);
      const changed = await fetchRecentChanges(source.domain, since);
      log('scraper', `Incremental: ${changed.length} pages changed since ${since.toISOString()}`);
      pagesToProcess = changed;
    } else {
      const titles = await fetchAllPageTitles(source.domain);
      log('scraper', `Found ${titles.length} pages`);
      const slice = maxPages ? titles.slice(0, maxPages) : titles;
      pagesToProcess = slice.map(t => ({ title: t }));
    }

    const allChunks: Chunk[] = [];
    let skipped = 0;
    let processed = 0;

    for (let i = 0; i < pagesToProcess.length; i += CONCURRENT_PAGES) {
      const batch = pagesToProcess.slice(i, i + CONCURRENT_PAGES);

      const results = await Promise.allSettled(
        batch.map(async ({ title }) => {
          const page = await fetchRenderedPage(source.domain, title);
          if (!page || !page.html) return null;

          if (!incremental && page.revid) {
            const { data: existing } = await supabase
              .from('wiki_chunks')
              .select('id')
              .eq('metadata->>source', source.name)
              .eq('metadata->>title', title)
              .eq('metadata->>revision_id', page.revid.toString())
              .limit(1);

            if (existing && existing.length > 0) {
              skipped++;
              return null;
            }
          }

          const sections = extractSections(page.html);
          return chunkPage(sections, title, source, page.revid);
        }),
      );

      for (const result of results) {
        if (result.status === 'fulfilled' && result.value) {
          allChunks.push(...result.value);
        } else if (result.status === 'rejected') {
          log('scraper', `Error: ${result.reason?.message ?? result.reason}`);
        }
      }

      processed += batch.length;
      if (processed % 50 === 0 || processed === pagesToProcess.length) {
        log('scraper', `Processed ${processed}/${pagesToProcess.length} pages (${allChunks.length} chunks, ${skipped} skipped)`);
      }

      await new Promise(r => setTimeout(r, RATE_LIMIT_MS));
    }

    log('scraper', `Chunking complete: ${allChunks.length} chunks from ${pagesToProcess.length - skipped} pages (${skipped} unchanged)`);

    if (allChunks.length === 0) {
      log('scraper', 'No new chunks to embed');
      continue;
    }

    log('scraper', 'Converting chunks to Q&A format...');
    const qaChunks = await convertChunksToQA(allChunks as any, openaiApiKey) as unknown as Chunk[];

    log('scraper', 'Embedding chunks...');
    const embedded = await embedChunks(qaChunks, openaiApiKey);

    log('scraper', 'Upserting to Supabase...');
    const upserted = await upsertChunks(supabase, embedded);

    log('scraper', `Done: ${upserted} chunks upserted for ${source.name}`);
  }
}
