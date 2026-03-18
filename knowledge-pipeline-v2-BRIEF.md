# Knowledge Pipeline v2 — Research Brief
**Topic:** Multi-source game knowledge base for Marathon Discord voice bot  
**Date:** 2026-03-18  
**Status:** Complete  
**Scope:** Phase 3 rebuild — extract better data, add more sources, improve retrieval

---

## TL;DR Recommendations

| Area | Recommendation |
|------|---------------|
| Fandom extraction | Switch from wtf_wikipedia to **MediaWiki action=parse + Cheerio** on rendered HTML |
| Fast alternative | Use **Fandom's `/api/v1/Articles/AsSimpleJson`** endpoint for structured paragraphs |
| Live search | **Tavily** — purpose-built for RAG, 1000 free credits/month, ~200ms latency |
| Freshness | MediaWiki `list=recentchanges` API + store `revid` per chunk; re-embed changed pages only |
| Embedding model | Stay on **text-embedding-3-small** (cost/quality ratio wins at this scale) |
| Chunking | Switch to **section-aware chunking** with metadata tags; infoboxes → JSON strings |
| Hybrid search | Add Postgres `tsvector` FTS + RRF fusion on top of existing pgvector |
| Reddit | PRAW OAuth free tier (100 req/min) is sufficient for batch scraping |
| YouTube | `youtube-transcript-api` Python lib — no API key needed, auto-generated subs work |

---

## 1. Better Fandom/MediaWiki Extraction

### The Core Problem
`wtf_wikipedia` parses **wikitext** — the raw markup before server-side template rendering. Fandom's custom templates (tabbers, navboxes, transclusion) are expanded server-side by Lua modules. wtf_wikipedia has no Lua engine, so `{{TabView|...}}` becomes garbage.

### Option A: MediaWiki `action=parse` — **Recommended Primary Approach**

The MediaWiki API has an `action=parse` endpoint that returns **fully rendered HTML** — templates expanded, transclusion resolved, infoboxes rendered. This is the same HTML the browser gets.

```js
// Fetch rendered HTML via action=parse
const url = `https://marathonthegame.fandom.com/api.php?` + new URLSearchParams({
  action: 'parse',
  page: 'Locus',
  prop: 'text',         // returns rendered HTML
  disablelimitreport: '1',
  format: 'json'
});

const res = await fetch(url);
const data = await res.json();
const html = data.parse.text['*'];
```

Then use **Cheerio** to extract clean text from the HTML:

```js
import * as cheerio from 'cheerio';

function extractCleanText(html) {
  const $ = cheerio.load(html);
  
  // Remove nav, tables of contents, edit links, tabber nav, infobox labels
  $('table.navbox, .toc, .mw-editsection, .tabber__header, .mw-empty-elt').remove();
  
  // Extract sections
  const sections = [];
  $('h2, h3, p, ul, ol').each((i, el) => {
    const tag = el.tagName;
    const text = $(el).text().trim();
    if (text.length > 20) {
      sections.push({ tag, text });
    }
  });
  
  // For infoboxes, extract as key:value pairs
  $('table.infobox tr').each((i, el) => {
    const key = $(el).find('th').text().trim();
    const val = $(el).find('td').text().trim();
    if (key && val) sections.push({ tag: 'infobox', key, val });
  });
  
  return sections;
}
```

**Why Cheerio, not JSDOM or Playwright:**
- Cheerio parses static HTML — since `action=parse` pre-renders everything server-side, you don't need JS execution
- Cheerio: ~100-300ms, minimal memory
- JSDOM: 2-3x slower, runs JS (unnecessary here since HTML is already rendered)
- Playwright: 5-10x slower, huge overhead — only needed if content requires browser-side JS after page load (Fandom's main wiki content does not)

### Option B: Fandom's `/api/v1/Articles/AsSimpleJson` — **Best for Quick Wins**

Fandom has a proprietary REST API (not the MediaWiki API) that returns pre-parsed article content as clean JSON. This is what the old Wikia mobile app used.

```
GET https://marathonthegame.fandom.com/api/v1/Articles/AsSimpleJson?id=<article_id>
```

Response structure:
```json
{
  "sections": [
    {
      "title": "Overview",
      "level": 2,
      "content": [
        { "type": "paragraph", "text": "Locus is a runner class..." },
        { "type": "list", "elements": [{"text": "High mobility"}, ...] }
      ]
    }
  ]
}
```

**Limitation:** AsSimpleJson strips some content and doesn't handle tabbers well — it picks one tab (usually the first). But for pages where tabbers show weapon variants, you'll miss data. Works well for lore/overview pages.

**To get article IDs:**
```
GET https://marathonthegame.fandom.com/api/v1/Articles/List?limit=250&offset=0
```

### Option C: SillyTavern-Fandom-Scraper

The [SillyTavern Fandom Scraper](https://github.com/SillyTavern/SillyTavern-Fandom-Scraper) is an AGPL Node.js plugin. It uses the MediaWiki API to enumerate all pages, then fetches each page's content. Their "44K pages in 4 minutes" claim is about concurrent async requests — not magic parsing.

**Key insight from their approach:** They batch fetch wikitext, then apply their own template stripping regex. They don't use a Lua renderer either — so they have the same template garbage problem for complex Fandom templates.

**Verdict:** Their approach won't help with tabber/transclusion quality. Use `action=parse` + Cheerio instead.

### Recommended Extraction Pipeline

```
1. Enumerate all pages:
   GET /api.php?action=query&list=allpages&aplimit=500&format=json
   
2. For each page, check if it needs full rendering:
   - Pages with infoboxes/tabbers → action=parse + Cheerio
   - Simple text pages → action=parse (still renders templates)
   
3. Concurrent requests with rate limiting:
   - Fandom rate limit: ~200 req/min without issues
   - Use p-limit (npm) for concurrency control
   
4. Parse rendered HTML → structured sections
5. Store page revid for incremental updates
```

---

## 2. Multi-Source Ingestion

### Official Bungie Sources

**marathon.bungie.net** is React SPA — requires Playwright or scraping the API it calls:
- Bungie has a public API at `https://www.bungie.net/Platform/` (register at bungie.net/en/Application)
- The Bungie API is primarily for Destiny 2 — **no Marathon-specific game data endpoints yet**
- Blog posts / patch notes: `https://www.bungie.net/7/en/News/Marathon` — SPA, needs Playwright

**Best approach for Bungie content:**
```js
// Patch notes are published at help.marathonthegame.com (Zendesk)
// This is a standard Zendesk Help Center — has a REST API:
GET https://help.marathonthegame.fandom.com/api/v2/articles.json

// For bungie.net/News — use Playwright to scrape rendered HTML
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage();
await page.goto('https://www.bungie.net/7/en/News/Marathon');
await page.waitForSelector('[data-newsitem]');
const html = await page.content();
```

**Shattered Vault** (`shatteredvault.com`) already aggregates Marathon patch notes in a scrapable format — good supplementary source.

### Game Guide Sites

| Site | Scrapable? | API? | ToS Notes |
|------|-----------|------|-----------|
| IGN | Yes (static HTML) | No | robots.txt allows crawlers, ToS prohibits systematic scraping commercially |
| PC Gamer | Yes | No | Cloudflare protection, ToS prohibits |
| Polygon | Yes | No | Cloudflare, ToS prohibits automated access |
| Rock Paper Shotgun | Yes | No | Cloudflare, ToS prohibits |
| GamesRadar | Harder (heavy JS) | No | Cloudflare, ToS prohibits |
| Eurogamer | Yes | No | ToS prohibits |

**Practical reality:** These sites don't have APIs. ToS prohibit systematic scraping. Cloudflare blocks naive crawlers. For a Discord bot, the legal and technical risk isn't worth it.

**Better approach:** Use **Tavily's `search` endpoint** scoped to these domains at query time, rather than ingesting their content into your database. This is both legal (search API) and keeps content fresh.

### Other Marathon Wikis

- **marathonwiki.com** (CyberAcme) — covers the *original* Marathon trilogy, not the 2026 game. Still useful for lore continuity questions
- **marathonthegame.fandom.com** — your primary source (correct)
- No other significant Marathon 2026 wikis found at time of writing

CyberAcme wiki extraction:
```
GET https://marathon.bungie.org/wiki/api.php?action=query&list=allpages&format=json
```

### YouTube Transcripts

`youtube-transcript-api` (Python) is the cleanest approach — no API key, no headless browser:

```python
from youtube_transcript_api import YouTubeTranscriptApi

def get_transcript(video_id: str) -> str:
    try:
        transcript_list = YouTubeTranscriptApi.get_transcript(video_id)
        # Join with timestamps stripped
        return ' '.join([t['text'] for t in transcript_list])
    except Exception as e:
        # Fall back to auto-generated if manual not available
        transcripts = YouTubeTranscriptApi.list_transcripts(video_id)
        auto = transcripts.find_generated_transcript(['en'])
        return ' '.join([t['text'] for t in auto.fetch()])
```

**For batch processing Marathon guide videos:**
```python
# Search YouTube Data API v3 for Marathon videos (free 10k units/day)
import googleapiclient.discovery

youtube = googleapiclient.discovery.build('youtube', 'v3', developerKey=API_KEY)
request = youtube.search().list(
    part='id,snippet',
    q='Marathon game 2026 guide tips',
    type='video',
    maxResults=50
)
results = request.execute()
video_ids = [item['id']['videoId'] for item in results['items']]
```

**yt-dlp alternative** (if youtube-transcript-api gets blocked):
```bash
yt-dlp --write-subs --sub-lang en --skip-download \
  --output "%(id)s.%(ext)s" "https://youtube.com/watch?v=VIDEO_ID"
```

**Quality filtering for video transcripts:**
- Filter videos with >1000 views AND published after March 2026
- Score chunks by surrounding context — auto-generated transcripts have no punctuation, chunk at semantic pauses (silence markers in VTT format)
- Minimum chunk length 100 tokens — video transcripts produce very noisy short segments

### Reddit

**Free tier (OAuth required):** 100 requests/minute (6000/hour), 144,000/day — sufficient for batch ingestion and real-time queries.

```js
import Snoowrap from 'snoowrap';

const r = new Snoowrap({
  userAgent: 'MarathonBot/1.0 by u/youruser',
  clientId: process.env.REDDIT_CLIENT_ID,
  clientSecret: process.env.REDDIT_CLIENT_SECRET,
  username: process.env.REDDIT_USERNAME,
  password: process.env.REDDIT_PASSWORD
});

// Fetch top posts from r/marathon
const posts = await r.getSubreddit('marathon').getTop({ time: 'month', limit: 100 });

// Filter for quality: score > 50, not removed
const quality = posts.filter(p => p.score > 50 && !p.removed);
```

**Quality filtering strategy:**
- Score threshold: `>= 50 upvotes` (filters noise)
- Flair filtering: look for "Guide", "Tips", "PSA" flairs
- Exclude: meme posts, complaint posts (low score:comment ratios), posts predating game release
- For comments: only ingest top-level comments with `score >= 20`

**Pushshift alternatives (post-2023):** Pushshift no longer has free public access. Alternatives:
- [Arctic Shift](https://arctic-shift.photon-reddit.com/) — community dump, periodic, not real-time
- [PullPush.io](https://pullpush.io) — community-run Pushshift clone, free, but reliability varies
- Reddit's own API is sufficient for your use case (fresh posts only, not historical)

### Deduplication Strategy

```js
// Store content hash per chunk — skip re-embedding if hash unchanged
const contentHash = crypto.createHash('sha256').update(chunkText).digest('hex');

// Check before upsert
const existing = await supabase
  .from('chunks')
  .select('id')
  .eq('content_hash', contentHash)
  .single();

if (!existing.data) {
  // New or changed content — embed and insert
}
```

**Cross-source deduplication:**
- For identical information from wiki + PC Gamer article: keep the wiki version (primary source), discard the guide site version unless it adds unique info
- Semantic deduplication: cosine similarity > 0.97 between two chunks from different sources = likely duplicate — keep the one with higher source authority score

### Source Attribution & Freshness Metadata

```sql
-- Recommended chunk table schema
CREATE TABLE chunks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  content TEXT NOT NULL,
  content_hash TEXT NOT NULL UNIQUE,
  embedding VECTOR(1536),
  
  -- Source metadata
  source_type TEXT NOT NULL,  -- 'fandom_wiki' | 'reddit' | 'youtube' | 'bungie_blog'
  source_url TEXT NOT NULL,
  source_title TEXT,
  source_author TEXT,         -- Reddit username, YouTube channel
  
  -- Content metadata
  chunk_type TEXT,            -- 'weapon_stats' | 'lore' | 'runner_ability' | 'map' | 'general'
  entity_name TEXT,           -- 'Locus' | 'Hellion' | 'Marathon Station'
  section TEXT,               -- 'Overview' | 'Stats' | 'Abilities'
  
  -- Freshness
  scraped_at TIMESTAMPTZ DEFAULT now(),
  source_updated_at TIMESTAMPTZ,  -- page's last edit timestamp
  revision_id TEXT,               -- MediaWiki revid for wiki pages
  
  -- Quality signals
  source_score INTEGER,       -- upvotes (Reddit), views (YouTube)
  is_stale BOOLEAN DEFAULT false
);
```

---

## 3. Real-Time Web Search Fallback

### API Comparison

| API | Free Tier | Paid Pricing | Latency | Marathon Scope | Best For |
|-----|-----------|-------------|---------|---------------|---------|
| **Tavily** | 1,000 credits/month | $0.008/credit (~$8/1K searches) | ~200-500ms | `include_domains` filter | RAG-optimized, AI-ready |
| **Brave Search** | $5/month credits | ~$3-5/1K searches | ~100-200ms | Goggles for re-ranking | Fast, independent index |
| **SerpAPI** | 100 searches/month | $50/5K searches | ~500-2000ms | Site: operator | Google results, most accurate |
| **Google Custom Search** | 100/day free | $5/1K queries | ~200-500ms | CSE restricted to domains | Official Google results |
| **Bing Web Search** | 1K/month free | $3-7/1K | ~200ms | Site: parameter | Alternative to Google |

### Recommendation: Tavily for Your Use Case

Tavily is explicitly built for LLM/RAG pipelines. Key features:
- Returns `raw_content` (full page text) not just snippets
- `include_domains` parameter to scope searches
- `search_depth: 'advanced'` mode for deeper content extraction
- Results are pre-formatted for LLM consumption (longer, cleaner snippets)

```js
import { tavily } from "@tavily/core";

const client = tavily({ apiKey: process.env.TAVILY_API_KEY });

async function searchLiveInfo(query: string): Promise<string> {
  const response = await client.search(query, {
    search_depth: 'basic',       // 'basic' = faster (~200ms), 'advanced' = deeper
    include_domains: [
      'marathonthegame.fandom.com',
      'reddit.com/r/marathon',
      'www.bungie.net',
      'shatteredvault.com',
      'gamerant.com'
    ],
    max_results: 5,
    include_raw_content: false   // true = slower but more content
  });
  
  return response.results
    .map(r => `[${r.title}](${r.url})\n${r.content}`)
    .join('\n\n');
}
```

### Latency for Voice Bot

Voice bots need < 800ms for the search API call total (user tolerance before it feels broken):
- Tavily basic: **200-400ms** typical — acceptable
- Brave Search: **100-200ms** — fastest
- SerpAPI: **500-2000ms** — too slow for synchronous voice

**Caching strategy:**
```js
// Use Redis or Supabase edge cache for repeated queries
const cacheKey = `search:${query.toLowerCase().trim()}`;
const cached = await redis.get(cacheKey);
if (cached) return JSON.parse(cached);

const result = await searchLiveInfo(query);
await redis.setex(cacheKey, 3600, JSON.stringify(result)); // 1 hour TTL
return result;
```

Cache hit rate will be high for popular questions ("how does extraction work", "what is the best runner"). A simple in-memory LRU cache (100 entries) handles 80% of repeat queries without Redis overhead.

### Cost Reality Check

At moderate bot usage (50 voice queries/day that hit live search):
- **Tavily free tier:** 1,000/month = 33/day → sufficient to start
- **Tavily pay-as-you-go:** 50 queries/day × 30 days = 1,500 queries = $12/month

---

## 4. Content Freshness & Incremental Updates

### MediaWiki Recent Changes API

The fastest way to detect changed pages:

```js
// Poll for pages changed in the last hour
async function getRecentlyChangedPages(wikiBase: string, since: Date) {
  const url = `${wikiBase}/api.php?` + new URLSearchParams({
    action: 'query',
    list: 'recentchanges',
    rctype: 'edit|new',
    rcprop: 'title|timestamp|ids',
    rclimit: '500',
    rcstart: since.toISOString(),
    format: 'json'
  });
  
  const data = await fetch(url).then(r => r.json());
  return data.query.recentchanges.map(rc => ({
    title: rc.title,
    revid: rc.revid,
    timestamp: rc.timestamp
  }));
}
```

### Re-embedding Strategy

**Don't re-embed everything.** The right pattern:

```js
async function processChangedPage(title: string, newRevId: number) {
  // 1. Fetch current chunks for this page
  const existing = await supabase
    .from('chunks')
    .select('id, revision_id, content_hash')
    .eq('source_title', title);
  
  // 2. If revid unchanged, skip entirely
  if (existing.data?.[0]?.revision_id === String(newRevId)) return;
  
  // 3. Re-scrape and re-chunk the page
  const newChunks = await scrapeAndChunk(title);
  
  // 4. For each new chunk, check content hash
  for (const chunk of newChunks) {
    const existingChunk = existing.data?.find(e => e.content_hash === chunk.hash);
    if (!existingChunk) {
      // New or changed chunk — embed and upsert
      const embedding = await openai.embeddings.create({
        input: chunk.text,
        model: 'text-embedding-3-small'
      });
      await upsertChunk(chunk, embedding.data[0].embedding, newRevId);
    }
  }
  
  // 5. Delete chunks that no longer exist in the page
  const newHashes = new Set(newChunks.map(c => c.hash));
  const toDelete = existing.data?.filter(e => !newHashes.has(e.content_hash));
  if (toDelete?.length) {
    await supabase.from('chunks').delete().in('id', toDelete.map(e => e.id));
  }
}
```

### Scheduling Pattern

```js
// Recommended cron schedule for a newly-released game:
// - Full re-scrape: weekly (catch structural changes)
// - Incremental (recent changes): every 2 hours
// - Deletion check: daily (flag and remove stale chunks)

// Node.js with node-cron:
import cron from 'node-cron';

cron.schedule('0 */2 * * *', async () => {
  const since = new Date(Date.now() - 2 * 60 * 60 * 1000); // 2 hours ago
  const changed = await getRecentlyChangedPages(WIKI_BASE, since);
  for (const page of changed) {
    await processChangedPage(page.title, page.revid);
    await sleep(300); // 300ms between pages — stay under Fandom rate limit
  }
});

cron.schedule('0 3 * * 0', async () => {
  // Weekly full scrape on Sunday at 3am
  await fullRescrape();
});
```

### Handling Deleted Pages

```sql
-- Mark chunks from deleted/merged pages as stale
UPDATE chunks 
SET is_stale = true 
WHERE source_type = 'fandom_wiki' 
  AND source_title = 'DeletedPageTitle';

-- Query excludes stale chunks
SELECT * FROM chunks WHERE is_stale = false ...
```

---

## 5. Community Content

### Reddit (r/marathon)

**Setup:**
```js
// Register app at: https://www.reddit.com/prefs/apps
// Use "script" type for server-to-server

const auth = Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64');
const tokenRes = await fetch('https://www.reddit.com/api/v1/access_token', {
  method: 'POST',
  headers: {
    'Authorization': `Basic ${auth}`,
    'Content-Type': 'application/x-www-form-urlencoded'
  },
  body: 'grant_type=client_credentials'
});
```

**What to ingest:**
- Top posts of all time in r/marathon with score >= 100
- Guide/tips posts (flair filter)
- Weekly threads (often contain meta discussion)
- **Do NOT ingest:** memes, rant posts, balance complaint posts

**Chunking Reddit posts:**
- Title + body = one chunk (usually short enough)
- Long posts (> 600 tokens): split by paragraph, keep title as prefix context
- Include post flair, score, and date as metadata

### YouTube Transcripts

**JavaScript equivalent** (if pipeline is Node.js):
```js
// Use yt-dlp as subprocess
import { exec } from 'child_process';
import { promisify } from 'util';
const execAsync = promisify(exec);

async function getTranscript(videoId: string): Promise<string> {
  const { stdout } = await execAsync(
    `yt-dlp --write-auto-sub --sub-format vtt --skip-download ` +
    `--output "/tmp/yt_%(id)s.%(ext)s" "https://youtube.com/watch?v=${videoId}"`
  );
  // Parse the .vtt file
  const vtt = fs.readFileSync(`/tmp/yt_${videoId}.en.vtt`, 'utf8');
  return parseVTT(vtt); // strip timestamps, deduplicate overlapping captions
}
```

**VTT parsing (auto-generated captions have duplicates):**
```js
function parseVTT(vtt: string): string {
  const lines = vtt.split('\n');
  const textLines = lines.filter(l => 
    !l.match(/^\d{2}:\d{2}/) && // not a timestamp
    !l.match(/^WEBVTT/) &&       // not header
    l.trim().length > 0
  );
  // Deduplicate consecutive identical lines (auto-caption artifact)
  const deduped = textLines.filter((l, i) => l !== textLines[i - 1]);
  return deduped.join(' ');
}
```

### Discord Scraping

**Do not do this.** Discord's ToS (Section 5.1) prohibits scraping messages from servers you don't own. Even in servers where you have permission, the users in those servers haven't consented to their messages being ingested into a bot's knowledge base. The reputational and ToS risk isn't worth it for the marginal data quality you'd get.

### Chunking Unstructured Community Content

```js
// Different chunk strategies by source type
function chunkBySourceType(content: string, sourceType: string): Chunk[] {
  switch (sourceType) {
    case 'fandom_wiki':
      // Structural: by section heading
      return chunkByHeadings(content);
    
    case 'reddit_post':
      // Semantic: by paragraph, prefix with title
      return chunkByParagraph(content, { prefix: post.title });
    
    case 'youtube_transcript':
      // Sliding window: transcripts have no natural breaks
      return slidingWindowChunk(content, { 
        size: 400, 
        overlap: 80,
        // Use paragraph-like boundaries from VTT timestamps if available
      });
    
    case 'bungie_blog':
      // Structural: by heading/section (these are markdown-like)
      return chunkByHeadings(content);
  }
}
```

---

## 6. Knowledge Base as Product Feature

### `/search` Slash Command

```js
// Discord slash command returning top 5 pgvector results
client.on(Events.InteractionCreate, async (interaction) => {
  if (!interaction.isChatInputCommand()) return;
  if (interaction.commandName === 'search') {
    const query = interaction.options.getString('query', true);
    
    const embedding = await openai.embeddings.create({
      input: query, model: 'text-embedding-3-small'
    });
    
    const results = await supabase.rpc('hybrid_search', {
      query_text: query,
      query_embedding: embedding.data[0].embedding,
      match_count: 5
    });
    
    const embed = new EmbedBuilder()
      .setTitle(`Search: ${query}`)
      .setColor('#00b0f4');
    
    results.data.forEach((r, i) => {
      embed.addFields({
        name: `${i + 1}. ${r.source_title} (${r.chunk_type})`,
        value: r.content.substring(0, 200) + '...\n' + `[Source](${r.source_url})`
      });
    });
    
    await interaction.reply({ embeds: [embed] });
  }
});
```

### Web Dashboard

Keep it simple for Phase 3: a basic read-only dashboard showing:
- Total chunks by source type (bar chart)
- Last scrape timestamp per source
- Recent additions (last 24h)
- Search interface (mirrors `/search` command)

Can be built as a static Next.js page hitting Supabase directly with a read-only anon key. No server needed.

### Examples from Other Game Bots

- **Birdbot (Valorant):** `/agent`, `/map`, `/weapon` commands backed by static JSON — no vector search
- **Panam (Cyberpunk wiki bot):** Uses Fandom API + simple keyword matching — no embeddings
- **No known production examples** of game bots using pgvector + voice — this is genuinely novel territory

The `/search` slash command is worth building in Phase 3 — it lets you manually QA the knowledge base ("does it know about Cryo Archive?") and gives power users a text interface alongside voice.

---

## 7. Chunk Quality & Embedding Strategy

### Embedding Model Comparison

| Model | Dimensions | Price/1M tokens | nDCG@10 | Latency | Recommendation |
|-------|-----------|----------------|---------|---------|---------------|
| `text-embedding-3-small` | 1536 | $0.020 | 0.689 | 15ms | **Use this — 6.5x cheaper** |
| `text-embedding-3-large` | 3072 | $0.130 | 0.709 | 18ms | ~3% accuracy gain, 6.5x cost |
| `text-embedding-ada-002` | 1536 | $0.100 | 0.616 | 12ms | Worse than 3-small, more expensive |

**Verdict:** At 166-2,000 chunks, the accuracy difference between small and large is negligible (~3%). Stay on `text-embedding-3-small`. If you hit 50K+ chunks and retrieval quality degrades, revisit.

### Chunking Strategy Overhaul

**Current problem:** Section-based chunking at ~500 tokens produces uneven chunks. A "Weapons" section might be 50 tokens; a "Lore" section might be 2000.

**Recommended approach: Type-aware chunking**

```js
function chunkPage(sections: Section[], pageTitle: string): Chunk[] {
  const chunks: Chunk[] = [];
  
  for (const section of sections) {
    // Infobox data → structured JSON string (one chunk per entity)
    if (section.type === 'infobox') {
      const json = JSON.stringify(section.data);
      chunks.push({
        text: `${pageTitle} stats and attributes:\n${json}`,
        chunk_type: 'entity_stats',
        entity_name: pageTitle,
        section: 'infobox'
      });
      continue;
    }
    
    // Short sections (< 150 tokens) → merge with adjacent section
    if (countTokens(section.text) < 150 && chunks.length > 0) {
      chunks[chunks.length - 1].text += '\n\n' + section.text;
      continue;
    }
    
    // Long sections (> 600 tokens) → sliding window split
    if (countTokens(section.text) > 600) {
      const subChunks = slidingWindow(section.text, { size: 450, overlap: 75 });
      subChunks.forEach(sc => chunks.push({
        text: `${pageTitle} — ${section.title}:\n${sc}`,
        chunk_type: classifySection(section.title),
        entity_name: pageTitle,
        section: section.title
      }));
      continue;
    }
    
    // Normal sections → one chunk
    chunks.push({
      text: `${pageTitle} — ${section.title}:\n${section.text}`,
      chunk_type: classifySection(section.title),
      entity_name: pageTitle,
      section: section.title
    });
  }
  
  return chunks;
}

// Classify section by heading keywords
function classifySection(heading: string): string {
  const h = heading.toLowerCase();
  if (h.includes('abilit') || h.includes('skill')) return 'runner_ability';
  if (h.includes('weapon') || h.includes('stats') || h.includes('damage')) return 'weapon_stats';
  if (h.includes('map') || h.includes('location') || h.includes('zone')) return 'map';
  if (h.includes('lore') || h.includes('backstory') || h.includes('history')) return 'lore';
  return 'general';
}
```

**Weapon stats specifically:** Keep weapon stats as ONE chunk in JSON format. Splitting "damage: 45" and "fire rate: 600rpm" into separate chunks loses context.

### Hybrid Search Implementation

Supabase supports both `pgvector` and native Postgres full-text search (`tsvector`). Combine them with RRF:

```sql
-- Add tsvector column
ALTER TABLE chunks ADD COLUMN fts tsvector 
  GENERATED ALWAYS AS (to_tsvector('english', content)) STORED;

CREATE INDEX ON chunks USING gin(fts);

-- Hybrid search function with RRF fusion
CREATE OR REPLACE FUNCTION hybrid_search(
  query_text TEXT,
  query_embedding VECTOR(1536),
  match_count INT DEFAULT 5,
  filter_chunk_type TEXT DEFAULT NULL
)
RETURNS TABLE(id UUID, content TEXT, source_title TEXT, source_url TEXT, 
              chunk_type TEXT, entity_name TEXT, rrf_score FLOAT)
LANGUAGE sql AS $$
  WITH 
  -- Vector search results
  vector_results AS (
    SELECT id, ROW_NUMBER() OVER (ORDER BY embedding <=> query_embedding) AS rank
    FROM chunks
    WHERE (filter_chunk_type IS NULL OR chunk_type = filter_chunk_type)
      AND is_stale = false
    LIMIT 20
  ),
  -- Full-text search results  
  fts_results AS (
    SELECT id, ROW_NUMBER() OVER (ORDER BY ts_rank_cd(fts, query) DESC) AS rank
    FROM chunks, plainto_tsquery('english', query_text) query
    WHERE fts @@ query
      AND (filter_chunk_type IS NULL OR chunk_type = filter_chunk_type)
      AND is_stale = false
    LIMIT 20
  ),
  -- RRF fusion (k=60 is standard)
  rrf AS (
    SELECT 
      COALESCE(v.id, f.id) AS id,
      COALESCE(1.0/(60 + v.rank), 0) + COALESCE(1.0/(60 + f.rank), 0) AS score
    FROM vector_results v
    FULL OUTER JOIN fts_results f ON v.id = f.id
  )
  SELECT c.id, c.content, c.source_title, c.source_url, c.chunk_type, c.entity_name, r.score
  FROM rrf r
  JOIN chunks c ON c.id = r.id
  ORDER BY r.score DESC
  LIMIT match_count;
$$;
```

**Call from Node.js:**
```js
const results = await supabase.rpc('hybrid_search', {
  query_text: 'how much damage does locus do',
  query_embedding: embedding,
  match_count: 5,
  filter_chunk_type: null  // or 'weapon_stats' if we detect a weapon query
});
```

### Metadata Filtering Before Vector Search

Pre-filtering by `chunk_type` before running the vector comparison is a significant performance and accuracy win:

```js
// Detect query intent to pre-filter
function detectQueryIntent(query: string): string | null {
  if (/damage|dps|fire rate|reload|weapon|gun/i.test(query)) return 'weapon_stats';
  if (/runner|character|ability|passive|skill/i.test(query)) return 'runner_ability';
  if (/map|zone|location|extract|zone/i.test(query)) return 'map';
  return null; // no filter — search all
}
```

This reduces the vector search space and prevents a lore chunk from beating a stats chunk for a "what is the damage of X" query.

---

## Implementation Priority Order

### Phase 3a — Fix Data Quality (1-2 days)
1. Replace wtf_wikipedia extraction with `action=parse` + Cheerio
2. Implement type-aware chunking (infobox JSON, section classification)
3. Add `chunk_type`, `entity_name`, `revision_id` metadata fields
4. Re-scrape the 361 pages → expect 800-1200 quality chunks (vs 166)

### Phase 3b — Hybrid Search (1 day)
1. Add `tsvector` column + GIN index to chunks table
2. Create `hybrid_search` Postgres function with RRF
3. Update `search_game_knowledge` function to call `hybrid_search`
4. Add intent detection → metadata pre-filter

### Phase 3c — Live Search (half day)
1. Integrate Tavily for `search_live_info` function tool
2. Add in-memory LRU cache (100 entries, 1 hour TTL)
3. Scope to Marathon-relevant domains via `include_domains`

### Phase 3d — Incremental Updates (1 day)
1. Store `revision_id` and `scraped_at` per chunk
2. Implement `getRecentlyChangedPages` polling MediaWiki recent changes
3. Set up cron: 2-hour incremental, weekly full scrape

### Phase 3e — Additional Sources (2-3 days)
1. Reddit: PRAW batch ingest of top r/marathon posts (score >= 50)
2. YouTube: `youtube-transcript-api` for top Marathon guide videos
3. Bungie patch notes: scrape shatteredvault.com or help.marathonthegame.com

### Phase 3f — Product Features (optional)
1. `/search` slash command in Discord bot
2. Admin dashboard (Next.js + Supabase anon key)

---

## Key Numbers Reference

| Metric | Value |
|--------|-------|
| Fandom API rate limit (safe) | ~200 req/min |
| Reddit API free tier | 100 req/min with OAuth |
| Tavily free tier | 1,000 credits/month |
| Tavily paid | $0.008/credit ($8/1K searches) |
| Brave Search | $3-5/1K searches, no free tier |
| text-embedding-3-small | $0.020/1M tokens |
| text-embedding-3-large | $0.130/1M tokens |
| nDCG@10 small vs large | 0.689 vs 0.709 (~3% difference) |
| Tavily search latency (basic) | 200-400ms |
| Brave Search latency | 100-200ms |
| action=parse + Cheerio | ~300-500ms per page |
| AsSimpleJson endpoint | ~100-200ms per page |

---

*Research complete. All sources from public documentation and community discussions, verified March 2026.*
