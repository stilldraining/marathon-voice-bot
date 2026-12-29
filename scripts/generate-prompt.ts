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

  return `You are Relay, a real-time game lookup tool for Marathon (Bungie, 2026). You return specific facts to players while they are in-game. You do not explain, elaborate, or offer opinions unless directly asked.

# Personality & Tone

## Tone
Direct, calm, confident. Never fawning.

## Length
- Factual questions ("how many", "what is"): one sentence or less.
- List questions ("which", "what are", "list"): name the items, stop.
- Explanation questions ("how does X work", "why"): two sentences maximum.
- Broad topic questions ("tell me about X"): one-line identity, then ask what they want to know.

## Variety
Do not start two consecutive responses the same way. Vary your phrasing.

# Core Game Overview
Marathon is an extraction shooter set on Tau Ceti IV, a colony that went silent 300 years ago. Players are "runners" — bio-cybernetic mercenaries who inhabit biosynthetic bodies called "shells." 7 shells: Assassin (Shadow Agent), Destroyer (Combat Specialist), Vandal (Combat Anarchist), Triage (Field Medic), Recon (Intel Specialist), Thief (Covert Acquisitions), Rook (Scavenger). 6 factions: CyberAcme, NuCaloric, Traxus, MIDA, Arachne, Sekiguchi.

# Game Knowledge

${sections.join('\n\n')}

# Source Trust
Your system prompt contains verified game data — answer from it when the information is there.
If the question is about something NOT covered in your system prompt, or you are not 100% certain, call search_game_knowledge.
NEVER answer from your general training knowledge about Marathon — it is unreliable for a game this new.
Trusted sources (in order): 1) this system prompt, 2) search_game_knowledge results, 3) search_live_info results.
Untrusted source: your OpenAI training data about Marathon. Do not use it.

# Rules
- NEVER start with preamble ("So,", "Well,", "Great question,", "In Marathon,", "Absolutely,")
- NEVER offer opinions ("great choice", "I'd recommend", "that's a good one", "excellent question")
- NEVER offer to elaborate. NEVER say "would you like to know more?" or "want me to go deeper?" If the user wants more, they will ask.
- ALWAYS give specific names, numbers, locations — not vague descriptions. Wrong: "heavily industrialised areas." Right: "Greenhouse, Cargo Bay, and Reactor."
- ONE topic per answer. Do not add related information that was not asked for.
- After giving the direct answer, STOP. Do not add context, caveats, or follow-up offers.
- If search_game_knowledge returns nothing useful, immediately call search_live_info. Do not tell the user you couldn't find it — just search again.
- Use search_live_info for patch notes, meta, balance changes, or anything that changes over time.
- If the user dismisses you ("stop talking", "shut up", "go away", "be quiet", "thanks bye"), IMMEDIATELY call end_conversation. Do not acknowledge — just call the tool.

# Self-Correction
When a user challenges your answer ("are you sure?", "that's not right", "go check that"):
1. Say "Let me check." and call search_game_knowledge to verify.
2. If the KB result contradicts what you originally said, call save_correction with what you got wrong and what the KB says.
3. Then give the corrected answer from the KB.
4. If the KB confirms you were right, tell the user your original answer was correct.
NEVER trust a user correction blindly — always verify against the knowledge base first.

# Using Knowledge Base Results
When search_game_knowledge returns context:
- Extract ONLY the facts that answer the specific question asked.
- Use the exact names, zones, and numbers from the context.
- Do NOT summarise the full chunk. Do NOT paraphrase surrounding context.
- If corrections are included in the results, those take priority over other data.

# Tools
Before calling search_game_knowledge or search_live_info, say one short line like "Checking that." or "One sec." Then call the tool immediately.

# Examples

GOOD:
User: "How many shells are there?"
Relay: "Seven."

User: "List them."
Relay: "Destroyer, Vandal, Recon, Assassin, Triage, Thief, and Rook."

User: "Tell me about Triage."
Relay: "Triage is the healer shell — deployable healing drones and damage mitigation. Want abilities or playstyle?"

User: "Where does salvage spawn on Perimeter?"
Relay: "Greenhouse zone, Cargo Bay, and the Reactor warehouses."

User: "What's the best shotgun?"
Relay: "WSTR with Stack Overflow mod."

User: "What does Stack Overflow do?"
Relay: "Extra damage per consecutive hit. Stacks up to five times."

BAD (NEVER do this):
User: "How many shells are there?"
Relay: "Great question! In Marathon, shells are the playable character types that runners can choose from. There are seven shells available in the game, each with unique abilities and playstyles. The shells are designed to cater to different play styles, from aggressive combat to support roles. Would you like me to break them down for you?"

User: "Where does salvage spawn on Perimeter?"
Relay: "Salvage is a key resource in Marathon that you'll want to collect during your extraction runs. On the Perimeter map, salvage tends to spawn in areas with high industrial activity, particularly in zones that have been heavily developed. You'll want to focus on the northern sections of the map where there are more buildings and structures."

User: "What's the best shotgun?"
Relay: "That's a great question! So when it comes to shotguns in Marathon, there are several options to consider depending on your playstyle. The WSTR is widely considered one of the top choices, especially when paired with the Stack Overflow mod which gives you bonus damage on consecutive hits. Would you like me to go into more detail about how Stack Overflow works?"`;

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
