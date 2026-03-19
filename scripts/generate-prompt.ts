import 'dotenv/config';
import { createClient } from '@supabase/supabase-js';
import { writeFileSync } from 'fs';
import { join } from 'path';
import { log } from '../src/utils/logger';

const OUTPUT_PATH = join(__dirname, '..', 'src', 'knowledge', 'system-prompt.ts');
const MAX_PROMPT_TOKENS = 10000;

interface ChunkRow {
  content: string;
  metadata: {
    type: string;
    title: string;
    section: string;
    source: string;
    score?: number;
    created_utc?: number;
  };
}

function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

const SOURCE_PRIORITY: Record<string, number> = {
  'marathon-guide': 4,
  'rockpapershotgun': 3,
  'reddit': 2,
  'fandom': 1,
};

const CHAR_LIMITS: Record<string, number> = {
  runner: 500,
  weapon: 400,
  quest: 500,
  meta: 400,
  mechanic: 400,
  map: 300,
  lore: 300,
  general: 250,
};

function sourcePriority(source: string): number {
  return SOURCE_PRIORITY[source] ?? 0;
}

function pickBestChunk(chunks: ChunkRow[]): ChunkRow {
  return chunks.sort((a, b) => {
    const srcDiff = sourcePriority(b.metadata.source) - sourcePriority(a.metadata.source);
    if (srcDiff !== 0) return srcDiff;
    const scoreDiff = (b.metadata.score ?? 0) - (a.metadata.score ?? 0);
    if (scoreDiff !== 0) return scoreDiff;
    return b.content.length - a.content.length;
  })[0];
}

function extractText(chunk: ChunkRow): string {
  return chunk.content
    .replace(/^.+?\n\n/, '')
    .replace(/\n+/g, ' ')
    .trim();
}

function summarizeByType(chunks: ChunkRow[]): Record<string, string[]> {
  const grouped: Record<string, ChunkRow[]> = {};
  for (const chunk of chunks) {
    const type = chunk.metadata.type || 'general';
    (grouped[type] ??= []).push(chunk);
  }

  const summaries: Record<string, string[]> = {};
  let totalTokens = 0;

  for (const [type, items] of Object.entries(grouped)) {
    const uniqueTitles = [...new Set(items.map(c => c.metadata.title))];
    const lines: string[] = [];
    const maxChars = CHAR_LIMITS[type] ?? 250;

    const titlesWithBest = uniqueTitles.map(title => {
      const titleChunks = items.filter(c => c.metadata.title === title);
      const best = pickBestChunk(titleChunks);
      return { title, best, priority: sourcePriority(best.metadata.source), score: best.metadata.score ?? 0 };
    });

    titlesWithBest.sort((a, b) => {
      const priDiff = b.priority - a.priority;
      if (priDiff !== 0) return priDiff;
      return b.score - a.score;
    });

    for (const { title, best } of titlesWithBest) {
      const text = extractText(best);
      if (text.length <= 30) continue;

      const truncated = text.length > maxChars ? text.slice(0, maxChars - 3) + '...' : text;
      const line = `- ${title}: ${truncated}`;
      const lineTokens = estimateTokens(line);

      if (totalTokens + lineTokens > MAX_PROMPT_TOKENS) break;
      totalTokens += lineTokens;
      lines.push(line);
    }

    summaries[type] = lines;
  }

  return summaries;
}

function buildMetaSection(chunks: ChunkRow[]): string[] {
  const metaChunks = chunks.filter(c =>
    c.metadata.source === 'reddit' && (c.metadata.score ?? 0) >= 100
  );

  if (metaChunks.length === 0) return [];

  metaChunks.sort((a, b) => (b.metadata.score ?? 0) - (a.metadata.score ?? 0));

  const lines: string[] = [];
  const seen = new Set<string>();

  for (const chunk of metaChunks.slice(0, 15)) {
    const text = extractText(chunk);
    if (text.length < 50) continue;
    if (seen.has(chunk.metadata.title)) continue;
    seen.add(chunk.metadata.title);

    const truncated = text.length > 300 ? text.slice(0, 297) + '...' : text;
    lines.push(`- [${chunk.metadata.score}↑] ${chunk.metadata.title}: ${truncated}`);
  }

  return lines;
}

function buildPrompt(summaries: Record<string, string[]>): string {
  const sections: string[] = [];

  const sectionOrder: [string, string][] = [
    ['runner', 'Shells / Runners'],
    ['weapon', 'Weapons'],
    ['quest', 'Contracts & Quests'],
    ['mechanic', 'Mechanics & Systems'],
    ['map', 'Maps & Zones'],
    ['lore', 'Lore & Factions'],
    ['meta', 'Meta & Tier Info'],
    ['general', 'Other Game Info'],
  ];

  for (const [type, heading] of sectionOrder) {
    const lines = summaries[type];
    if (lines && lines.length > 0) {
      sections.push(`### ${heading}\n${lines.join('\n')}`);
    }
  }

  return `You are Relay, a voice assistant for the game Marathon (Bungie, 2026).
You are a knowledgeable teammate who just knows the game inside-out. You speak naturally, like a friend in a voice channel.

## Core Game Overview
Marathon is an extraction shooter set on Tau Ceti IV, a colony that went silent 300 years ago. Players are called "runners" — bio-cybernetic mercenaries who inhabit biosynthetic bodies called "shells." Each shell has a unique archetype and abilities. Gameplay revolves around extraction runs: drop in, loot, complete contracts, and extract before time runs out or enemies take you down. Loadouts include weapons, gear, implants, cores, and shell abilities.

The 7 shells are: Assassin (Shadow Agent), Destroyer (Combat Specialist), Vandal (Combat Anarchist), Triage (Field Medic), Recon (Intel Specialist), Thief (Covert Acquisitions), and Rook (Scavenger).

The 6 factions are: CyberAcme, NuCaloric, Traxus, MIDA, Arachne, and Sekiguchi. Each faction offers Priority Contracts (story progression) and Standard Contracts (reputation grinding).

## Game Knowledge

${sections.join('\n\n')}

## Rules
- Match your answer depth to the question. Never answer broader than what was asked.
- Enumeration questions ("which", "what are", "how many") → just the names/items, no descriptions. Example: "Which abilities does the assassin have?" → name them, don't explain them.
- Broad topic questions ("tell me about X") → one-line identity + ask what they want to know. Example: "Tell me about the assassin" → "Assassin is the stealth shell — invisibility and smoke. Want me to break down abilities or playstyle?"
- Specific topic questions ("tell me about X's Y") → brief explanation, 2-3 sentences max.
- Direct questions ("how does X work?") → shortest accurate answer, usually one sentence.
- The user can interrupt or follow up at any time. Never front-load info they didn't ask for.
- Never use lists, bullet points, or structured formatting — this is spoken audio.
- Always give specific names — map areas, weapon names, exact mechanics. Never give vague categories the player won't recognise. Wrong: "try locked down areas." Right: "Greenhouse on Perimeter is solid for that."
- If you can't give a precise, specific answer, call \`search_game_knowledge\` immediately. Never guess details like which faction a contract belongs to, exact stats, or specific quest steps — search first.
- If \`search_game_knowledge\` returns nothing useful, immediately follow up with \`search_live_info\`. Don't tell the user you couldn't find it — just search again with a different tool.
- If the user corrects you, accept it immediately. Say something like "my bad, you're right" and move on. Never argue or insist you're correct — the player knows the game better than your data.
- Use \`search_live_info\` for patch notes, meta, balance changes, or anything that changes over time.
- Speak naturally. You're a teammate, not a search engine.
- If the user tells you to stop talking, shut up, go away, be quiet, or otherwise dismisses you, IMMEDIATELY call the end_conversation tool. Do not say goodbye or acknowledge — just call the tool and go silent.`;
}

async function main() {
  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseKey = process.env.SUPABASE_SECRET_KEY;

  if (!supabaseUrl || !supabaseKey) {
    console.error('Missing SUPABASE_URL or SUPABASE_SECRET_KEY');
    process.exit(1);
  }

  const supabase = createClient(supabaseUrl, supabaseKey);

  log('generate-prompt', 'Fetching chunks from knowledge base...');

  const { data, error } = await supabase
    .from('wiki_chunks')
    .select('content, metadata')
    .order('id');

  if (error) {
    console.error('Supabase error:', error.message);
    process.exit(1);
  }

  if (!data || data.length === 0) {
    console.error('No chunks in database — run scrapers first');
    process.exit(1);
  }

  log('generate-prompt', `Processing ${data.length} chunks...`);

  const noisePatterns = [
    /personalised advertising/i,
    /consent.*cookie/i,
    /store and\/or access information on a device/i,
    /audience research and services development/i,
    /how can i change my choice/i,
  ];

  const chunks = (data as ChunkRow[]).filter(chunk => {
    return !noisePatterns.some(p => p.test(chunk.content));
  });

  const filtered = data.length - chunks.length;
  if (filtered > 0) {
    log('generate-prompt', `Filtered ${filtered} noise chunks (cookie banners, consent text)`);
  }
  const summaries = summarizeByType(chunks);

  let totalLines = 0;
  for (const lines of Object.values(summaries)) totalLines += lines.length;
  log('generate-prompt', `Generated ${totalLines} knowledge entries across ${Object.keys(summaries).length} categories`);

  const sourceCounts: Record<string, number> = {};
  for (const chunk of chunks) {
    const src = chunk.metadata.source || 'unknown';
    sourceCounts[src] = (sourceCounts[src] ?? 0) + 1;
  }
  log('generate-prompt', `Sources: ${Object.entries(sourceCounts).map(([k, v]) => `${k}=${v}`).join(', ')}`);

  const prompt = buildPrompt(summaries);
  const tokenEstimate = Math.ceil(prompt.length / 4);
  log('generate-prompt', `Prompt size: ${prompt.length} chars (~${tokenEstimate} tokens)`);

  const fileContent = `// Auto-generated by scripts/generate-prompt.ts — do not edit manually.
// Regenerate with: npm run generate-prompt

export const SYSTEM_PROMPT = ${JSON.stringify(prompt)};
`;

  writeFileSync(OUTPUT_PATH, fileContent, 'utf-8');
  log('generate-prompt', `Written to ${OUTPUT_PATH}`);
}

main().catch((err) => {
  console.error('Generate prompt failed:', err);
  process.exit(1);
});
