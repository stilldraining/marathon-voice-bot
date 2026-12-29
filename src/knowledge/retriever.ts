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

export interface CorrectionResult {
  wrong_claim: string;
  verified_answer: string;
  source_query: string;
}

export async function retrieveContext(
  query: string,
  config: RetrieverConfig,
): Promise<{ results: RetrievalResult[]; corrections: CorrectionResult[] }> {
  const end = timer('retriever');

  const embedding = await embedQuery(query, config.openaiApiKey);
  const filterType = detectQueryType(query);

  const supabase = createClient(config.supabaseUrl, config.supabaseKey);

  const [searchResult, correctionsResult] = await Promise.all([
    supabase.rpc('hybrid_search', {
      query_text: query,
      query_embedding: JSON.stringify(embedding),
      match_count: MATCH_COUNT,
      match_threshold: 0.3,
      filter_type: filterType,
    }),
    supabase
      .from('corrections')
      .select('wrong_claim, verified_answer, source_query')
      .textSearch('wrong_claim', query.split(/\s+/).slice(0, 4).join(' & '), { type: 'plain' })
      .order('created_at', { ascending: false })
      .limit(3),
  ]);

  end();

  const { data, error } = searchResult;

  if (error) {
    log('retriever', `Supabase RPC error: ${error.message}`);
  }

  const results: RetrievalResult[] = (data || []).map((row: any) => ({
    content: row.content,
    similarity: row.rrf_score,
    metadata: row.metadata,
  }));

  if (results.length === 0) {
    log('retriever', `No matches for: "${query}"${filterType ? ` (type: ${filterType})` : ''}`);
  } else {
    log('retriever', `Found ${results.length} chunks via hybrid search${filterType ? ` (type: ${filterType})` : ''} (top RRF: ${results[0].similarity.toFixed(4)})`);
  }

  const corrections: CorrectionResult[] = correctionsResult.data || [];
  if (corrections.length > 0) {
    log('retriever', `Found ${corrections.length} relevant correction(s)`);
  }

  return { results, corrections };
}

export function formatResultsForModel(results: RetrievalResult[], corrections: CorrectionResult[] = []): string {
  const parts: string[] = [];

  if (corrections.length > 0) {
    const correctionBlock = corrections
      .map((c) => `⚠ CORRECTION: Previously said "${c.wrong_claim}" — verified answer: "${c.verified_answer}"`)
      .join('\n');
    parts.push(`# Past Corrections (take priority)\n${correctionBlock}`);
  }

  if (results.length > 0) {
    const resultBlock = results
      .map((r, i) => `[${i + 1}] ${r.content}`)
      .join('\n\n---\n\n');
    parts.push(resultBlock);
  }

  if (parts.length === 0) {
    return 'No relevant information found in the knowledge base.';
  }

  return parts.join('\n\n');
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
