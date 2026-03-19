import { createClient } from '@supabase/supabase-js';
import { log, timer } from '../utils/logger';

const EMBEDDING_MODEL = 'text-embedding-3-small';
const EMBEDDING_DIMENSIONS = 1536;
const MATCH_COUNT = 3;

export interface RetrievalResult {
  content: string;
  similarity: number;
  metadata: Record<string, any>;
}

export interface RetrieverConfig {
  supabaseUrl: string;
  supabaseKey: string;
  openaiApiKey: string;
}

function detectQueryType(query: string): string | null {
  const q = query.toLowerCase();
  if (/damage|dps|fire rate|reload|weapon|gun|rifle|shotgun|pistol|sidearm|ammo/.test(q)) return 'weapon';
  if (/runner|shell|character|ability|passive|skill|archetype/.test(q)) return 'runner';
  if (/map|zone|location|extract|area|region|quarantine|greenhouse/.test(q)) return 'map';
  if (/contract|quest|mission|objective/.test(q)) return 'quest';
  if (/lore|story|faction|history|cybercme|sekiguchi|nucaloric|uesc/.test(q)) return 'lore';
  if (/implant|core|mod|perk|mechanic|loadout|salvage/.test(q)) return 'mechanic';
  return null;
}

export async function retrieveContext(
  query: string,
  config: RetrieverConfig,
): Promise<RetrievalResult[]> {
  const end = timer('retriever');

  const embedding = await embedQuery(query, config.openaiApiKey);
  const filterType = detectQueryType(query);

  const supabase = createClient(config.supabaseUrl, config.supabaseKey);

  const { data, error } = await supabase.rpc('hybrid_search', {
    query_text: query,
    query_embedding: JSON.stringify(embedding),
    match_count: MATCH_COUNT,
    match_threshold: 0.3,
    filter_type: filterType,
  });

  end();

  if (error) {
    log('retriever', `Supabase RPC error: ${error.message}`);
    return [];
  }

  if (!data || data.length === 0) {
    log('retriever', `No matches for: "${query}"${filterType ? ` (type: ${filterType})` : ''}`);
    return [];
  }

  log('retriever', `Found ${data.length} chunks via hybrid search${filterType ? ` (type: ${filterType})` : ''} (top RRF: ${data[0].rrf_score.toFixed(4)})`);

  return data.map((row: any) => ({
    content: row.content,
    similarity: row.rrf_score,
    metadata: row.metadata,
  }));
}

export function formatResultsForModel(results: RetrievalResult[]): string {
  if (results.length === 0) {
    return 'No relevant information found in the knowledge base.';
  }

  return results
    .map((r, i) => `[${i + 1}] ${r.content}`)
    .join('\n\n---\n\n');
}

async function embedQuery(text: string, apiKey: string): Promise<number[]> {
  const res = await fetch('https://api.openai.com/v1/embeddings', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: EMBEDDING_MODEL,
      input: text,
      dimensions: EMBEDDING_DIMENSIONS,
    }),
  });

  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Embedding API error: ${res.status} ${err}`);
  }

  const data = await res.json();
  return data.data[0].embedding;
}
