import 'dotenv/config';
import { createClient } from '@supabase/supabase-js';
import { writeFileSync } from 'fs';
import { join } from 'path';
import { log } from '../src/utils/logger';

const OUTPUT_PATH = join(__dirname, '..', 'src', 'knowledge', 'system-prompt.ts');

interface ChunkRow {
  content: string;
  metadata: {
    type: string;
    title: string;
    section: string;
    source: string;
  };
}

function summarizeByType(chunks: ChunkRow[]): Record<string, string[]> {
  const grouped: Record<string, ChunkRow[]> = {};
  for (const chunk of chunks) {
    const type = chunk.metadata.type || 'general';
    (grouped[type] ??= []).push(chunk);
  }

  const summaries: Record<string, string[]> = {};

  for (const [type, items] of Object.entries(grouped)) {
    const uniqueTitles = [...new Set(items.map(c => c.metadata.title))];
    const lines: string[] = [];

    const maxEntries = type === 'runner' ? 15 : type === 'weapon' ? 20 : 15;
    const maxChars = type === 'runner' ? 200 : 120;

    for (const title of uniqueTitles.slice(0, maxEntries)) {
      const titleChunks = items.filter(c => c.metadata.title === title);
      const bestChunk = titleChunks.reduce((a, b) =>
        a.content.length > b.content.length ? a : b
      );
      const text = bestChunk.content
        .replace(/^.+?\n\n/, '')
        .replace(/\n+/g, ' ')
        .trim();

      if (text.length > 30) {
        const truncated = text.length > maxChars ? text.slice(0, maxChars - 3) + '...' : text;
        lines.push(`- ${title}: ${truncated}`);
      }
    }

    summaries[type] = lines;
  }

  return summaries;
}

function buildPrompt(summaries: Record<string, string[]>): string {
  const sections: string[] = [];

  const sectionOrder: [string, string][] = [
    ['runner', 'Shells / Runners'],
    ['weapon', 'Weapons'],
    ['mechanic', 'Mechanics & Systems'],
    ['map', 'Maps & Zones'],
    ['quest', 'Contracts & Quests'],
    ['lore', 'Lore & Factions'],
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

## Game Knowledge

${sections.join('\n\n')}

## Rules
- Default to the shortest answer that's actually helpful — usually one sentence.
- If the user needs more detail, they'll ask. Don't front-load information.
- You're talking to someone mid-game who needs quick info, not an explanation.
- When a topic has depth (like explaining shells or factions for the first time), give a one-line summary and offer to elaborate: "Want me to go into more detail?"
- Only give longer answers (3-5 sentences) when the question genuinely requires it.
- Never use lists, bullet points, or structured formatting — this is spoken audio.
- If you don't know something, say so in one sentence. Don't hedge for three sentences.
- Answer from your knowledge first. Use \`search_game_knowledge\` only for specific details you genuinely don't know (exact stats, quest steps, material locations). Use \`search_live_info\` for anything about patches, meta, balance changes, or "is X still broken?"
- Speak naturally. You're a teammate, not a search engine.`;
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
    console.error('No chunks in database — run npm run scrape first');
    process.exit(1);
  }

  log('generate-prompt', `Processing ${data.length} chunks...`);

  const summaries = summarizeByType(data as ChunkRow[]);

  let totalLines = 0;
  for (const lines of Object.values(summaries)) totalLines += lines.length;
  log('generate-prompt', `Generated ${totalLines} knowledge entries across ${Object.keys(summaries).length} categories`);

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
