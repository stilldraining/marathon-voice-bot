import { tavily } from '@tavily/core';
import { log, timer } from '../utils/logger';

const MARATHON_DOMAINS = [
  'marathonthegame.fandom.com',
  'reddit.com/r/marathon',
  'www.bungie.net',
  'shatteredvault.com',
  'pcgamer.com',
  'ign.com',
];

const MAX_RESULTS = 5;
const CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour
const CACHE_MAX_ENTRIES = 100;

interface CacheEntry {
  result: string;
  timestamp: number;
}

const cache = new Map<string, CacheEntry>();

function cacheKey(query: string): string {
  return query.toLowerCase().trim();
}

function pruneCache(): void {
  if (cache.size <= CACHE_MAX_ENTRIES) return;
  const entries = [...cache.entries()].sort((a, b) => a[1].timestamp - b[1].timestamp);
  const toRemove = entries.slice(0, entries.length - CACHE_MAX_ENTRIES);
  for (const [key] of toRemove) cache.delete(key);
}

export async function searchLiveInfo(query: string, apiKey: string): Promise<string> {
  const key = cacheKey(query);

  const cached = cache.get(key);
  if (cached && Date.now() - cached.timestamp < CACHE_TTL_MS) {
    log('live-search', `Cache hit for: "${query}"`);
    return cached.result;
  }

  const end = timer('live-search');

  try {
    const client = tavily({ apiKey });

    const response = await client.search(query + ' Marathon game 2026', {
      searchDepth: 'basic',
      includeDomains: MARATHON_DOMAINS,
      maxResults: MAX_RESULTS,
      includeRawContent: false,
    });

    end();

    if (!response.results || response.results.length === 0) {
      log('live-search', `No results for: "${query}"`);
      return 'No relevant live results found.';
    }

    log('live-search', `Found ${response.results.length} results for: "${query}"`);

    const formatted = response.results
      .map((r: any, i: number) => `[${i + 1}] ${r.title}\n${r.content}\nSource: ${r.url}`)
      .join('\n\n---\n\n');

    cache.set(key, { result: formatted, timestamp: Date.now() });
    pruneCache();

    return formatted;
  } catch (err: any) {
    end();
    log('live-search', `Tavily error: ${err.message}`);
    return `Live search failed: ${err.message}`;
  }
}
