import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { createHash } from 'crypto';
import { log } from '../utils/logger';

export const EMBEDDING_MODEL = 'text-embedding-3-small';
export const EMBEDDING_DIMENSIONS = 1536;
export const MAX_TOKENS_PER_CHUNK = 500;
export const OVERLAP_TOKENS = 100;
export const MIN_CONTENT_LENGTH = 100;
export const EMBED_BATCH_SIZE = 50;

export interface Chunk {
  content: string;
  metadata: {
    source: string;
    title: string;
    section: string;
    url: string;
    revision_id?: number | null;
    type: string;
    stability: 'stable' | 'dynamic';
    content_hash: string;
    score?: number;
    created_utc?: number;
  };
}

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export function contentHash(content: string): string {
  return createHash('sha256').update(content).digest('hex').slice(0, 16);
}

export function inferType(title: string): string {
  const lower = title.toLowerCase();
  if (/weapon|gun|rifle|shotgun|pistol|smg|sniper|ammo|scar|hmg|hpr|lmg|dmr|marksman|assault|sidearm|repeater|demolition|auto shotgun|tier list.*gun|best.*gun/.test(lower)) return 'weapon';
  if (/runner|shell|character|class|assassin|destroyer|vandal|triage|recon|thief|rook|shadow agent|combat specialist|combat anarchist|field medic|intel specialist|covert acquisitions|scavenger|tier list.*shell|best.*shell|best.*runner/.test(lower)) return 'runner';
  if (/map|zone|area|location|region|quarantine|greenhouse|cryo|station|archive|perimeter|dire marsh|outpost/.test(lower)) return 'map';
  if (/quest|contract|mission|objective|priority contract|equitable distribution/.test(lower)) return 'quest';
  if (/lore|story|faction|history|cyberacme|sekiguchi|nucaloric|uesc|traxus|mida|arachne/.test(lower)) return 'lore';
  if (/implant|core|mod|perk|mechanic|system|gameplay|extract|loadout|salvage|datacard|tip|beginner|guide|credit/.test(lower)) return 'mechanic';
  if (/meta|tier|ranking|best|worst|patch|update|nerf|buff|balance/.test(lower)) return 'meta';
  return 'general';
}

export function inferStability(title: string, type: string): 'stable' | 'dynamic' {
  if (/patch|update|nerf|buff|meta|balance|tier|changelog/.test(title.toLowerCase())) return 'dynamic';
  if (type === 'meta') return 'dynamic';
  if (['lore', 'map', 'quest'].includes(type)) return 'stable';
  return 'stable';
}

export function splitWithOverlap(text: string, maxTokens: number = MAX_TOKENS_PER_CHUNK, overlapTokens: number = OVERLAP_TOKENS): string[] {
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

export function makeChunks(
  text: string,
  title: string,
  section: string,
  source: string,
  url: string,
  type: string,
  extraMeta?: Partial<Chunk['metadata']>,
): Chunk[] {
  if (text.length < MIN_CONTENT_LENGTH) return [];

  const stability = inferStability(title, type);
  const header = section ? `${title} — ${section}` : title;
  const chunks: Chunk[] = [];

  if (estimateTokens(text) <= MAX_TOKENS_PER_CHUNK) {
    const content = `${header}\n\n${text}`;
    chunks.push({
      content,
      metadata: {
        source, title, section, url, type, stability,
        content_hash: contentHash(content),
        ...extraMeta,
      },
    });
  } else {
    const splits = splitWithOverlap(text);
    for (let i = 0; i < splits.length; i++) {
      const label = splits.length > 1 ? `${header} (part ${i + 1})` : header;
      const content = `${label}\n\n${splits[i]}`;
      chunks.push({
        content,
        metadata: {
          source, title, section, url, type, stability,
          content_hash: contentHash(content),
          ...extraMeta,
        },
      });
    }
  }

  return chunks;
}

const QA_BATCH_SIZE = 10;
const QA_RATE_LIMIT_MS = 500;
const QA_SYSTEM_PROMPT = `You are a data processing tool. Convert the given game knowledge text into concise Q&A pairs.

Rules:
- Generate 1-5 Q&A pairs per input, depending on how many distinct facts are present.
- Questions should be what a player would actually ask in voice chat (natural, short).
- Answers must be SHORT: one sentence for facts, a comma-separated list for enumerations.
- Use exact names, numbers, and locations from the source text. Do not add information not in the text.
- Skip flavour text, community opinions, and subjective content — only extract actionable game facts.
- If the text is a table of stats, produce one Q&A per meaningful row or grouping.
- Output format — one pair per line, no blank lines between pairs:
Q: [question]
A: [answer]`;

export async function convertChunksToQA(
  chunks: Chunk[],
  apiKey: string,
): Promise<Chunk[]> {
  const results: Chunk[] = [];
  let converted = 0;
  let skipped = 0;

  for (let i = 0; i < chunks.length; i += QA_BATCH_SIZE) {
    const batch = chunks.slice(i, i + QA_BATCH_SIZE);

    const batchResults = await Promise.allSettled(
      batch.map(async (chunk) => {
        if (chunk.content.length < MIN_CONTENT_LENGTH) {
          return chunk;
        }

        try {
          const res = await fetch('https://api.openai.com/v1/chat/completions', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${apiKey}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              model: 'gpt-4o-mini',
              messages: [
                { role: 'system', content: QA_SYSTEM_PROMPT },
                { role: 'user', content: chunk.content },
              ],
              temperature: 0.1,
              max_tokens: 500,
            }),
          });

          if (!res.ok) {
            const err = await res.text();
            log('qa-convert', `API error for "${chunk.metadata.title}": ${res.status} ${err}`);
            return chunk;
          }

          const data = await res.json();
          const qaText = data.choices?.[0]?.message?.content?.trim();

          if (!qaText || qaText.length < 20) {
            return chunk;
          }

          return {
            content: `${chunk.metadata.title}\n\n${qaText}`,
            metadata: {
              ...chunk.metadata,
              content_hash: contentHash(`${chunk.metadata.title}\n\n${qaText}`),
            },
          } as Chunk;
        } catch (err: any) {
          log('qa-convert', `Error converting "${chunk.metadata.title}": ${err.message}`);
          return chunk;
        }
      }),
    );

    for (const result of batchResults) {
      if (result.status === 'fulfilled') {
        results.push(result.value);
        converted++;
      } else {
        skipped++;
      }
    }

    if ((i + QA_BATCH_SIZE) % 50 === 0 || i + QA_BATCH_SIZE >= chunks.length) {
      log('qa-convert', `Converted ${Math.min(i + QA_BATCH_SIZE, chunks.length)}/${chunks.length} chunks`);
    }

    if (i + QA_BATCH_SIZE < chunks.length) {
      await new Promise(r => setTimeout(r, QA_RATE_LIMIT_MS));
    }
  }

  log('qa-convert', `Done: ${converted} converted, ${skipped} skipped`);
  return results;
}

export async function embedChunks(chunks: Chunk[], apiKey: string): Promise<{ chunk: Chunk; embedding: number[] }[]> {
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

    log('embed', `Embedded ${Math.min(i + EMBED_BATCH_SIZE, chunks.length)}/${chunks.length} chunks`);
  }

  return results;
}

export async function upsertChunks(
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
      log('upsert', `Upsert error: ${error.message}`);
    } else {
      upserted++;
    }
  }

  return upserted;
}

export function createSupabaseClient(url: string, key: string): SupabaseClient {
  return createClient(url, key);
}

export interface ScraperEnv {
  openaiApiKey: string;
  supabaseUrl: string;
  supabaseKey: string;
}

export function loadEnv(): ScraperEnv {
  const openaiApiKey = process.env.OPENAI_API_KEY;
  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseKey = process.env.SUPABASE_SECRET_KEY;

  if (!openaiApiKey) throw new Error('Missing OPENAI_API_KEY');
  if (!supabaseUrl) throw new Error('Missing SUPABASE_URL');
  if (!supabaseKey) throw new Error('Missing SUPABASE_SECRET_KEY');

  return { openaiApiKey, supabaseUrl, supabaseKey };
}
