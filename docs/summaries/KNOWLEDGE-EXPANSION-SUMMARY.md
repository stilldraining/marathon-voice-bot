# Knowledge Expansion Summary

## Problem

The bot's general knowledge was too thin. It hedged on questions it should have known (contracts, shell details, weapon stats) because:

- The Fandom wiki had incomplete/placeholder data — contract tables were full of "Example" placeholders and empty rows
- The system prompt was aggressively truncated to ~4,000 tokens (~120 chars per entry, max 15-20 entries per type)
- The bot relied on RAG search for things that should have been in its head
- No community-sourced knowledge — it missed meta opinions, player-tested tips, and real gameplay experience

## What Changed

### New Data Sources

**Rock Paper Shotgun** — 9 Marathon guide articles scraped via HTTP + Cheerio (no auth needed, traditional server-rendered HTML). Covers all 6 factions' Priority Contracts, weapon tier list (28 guns ranked S through D), shell tier list, beginner tips, credits farming, best cores, best upgrades, and the Data Reconstruction walkthrough. Content is synthesized into the knowledge base, not reproduced verbatim. **97 chunks.**

**Reddit r/Marathon** — Top posts and highest-upvoted comments scraped via Reddit's public JSON API (append `.json` to any URL). Score-based quality filtering: 50+ upvotes for posts, 10+ for comments. Each post becomes a document combining title + body + top community responses. Supports `--recent` mode for weekly incremental scraping. Captures community consensus (what's strong, what's weak, player-tested tips, patch reactions) that guides and wikis miss. **104 chunks.**

**marathon-guide.com** — React SPA scraped via Playwright (headless Chromium). Currently extracts limited content due to client-side routing; the site's links don't use standard `<a>` tags. Can be improved later. **3 chunks.**

### Wiki Scraper Quality Fixes

- Placeholder rows filtered: table rows containing "Example" or all-empty cells are now skipped
- Chunk overlap increased from 10% to 20% (50 → 100 token overlap), matching the industry best practice for retrieval quality improvement

### System Prompt Overhaul

The prompt generation script (`scripts/generate-prompt.ts`) was completely rewritten:

| Metric | Before | After |
|--------|--------|-------|
| Token budget | ~4,000 | ~12,000 |
| Chars per entry | 120-200 | 300-500 (core types) |
| Max entries per type | 15-20 | All available (budget-limited) |
| Categories | 7 | 8 (added Meta & Tier Info) |
| Community section | None | 15 highest-scored Reddit posts |
| Source prioritization | None | guide > RPS > Reddit > wiki |

New features:
- **Source-prioritized entries**: guide and RPS data ranks above sparse wiki stubs
- **Score-weighted Reddit content**: higher-upvoted posts get priority placement
- **Community Meta section**: sourced from r/Marathon posts with 100+ upvotes, framed as "the community generally thinks..."
- **Noise filtering**: cookie banners and consent text from scraped sites are automatically stripped
- **Explicit Contracts section**: contracts are no longer lumped into a generic "quest" type

### Prompt Rules Update

Added a search chaining rule: if `search_game_knowledge` returns nothing useful, the model immediately follows up with `search_live_info` instead of telling the user it couldn't find the answer. Applied to both the generated prompt and the fallback prompt.

## Knowledge Base Stats

| Source | Chunks |
|--------|--------|
| Fandom wiki | 350 |
| Reddit r/Marathon | 104 |
| Rock Paper Shotgun | 97 |
| marathon-guide.com | 3 |
| Curated | 1 |
| **Total** | **555** |

## New Files

| File | Purpose |
|------|---------|
| `src/knowledge/shared.ts` | Shared utilities (embedding, upsert, chunking, helpers) used by all scrapers |
| `src/knowledge/rps-scraper.ts` | Rock Paper Shotgun article scraper |
| `src/knowledge/reddit-scraper.ts` | Reddit r/Marathon scraper with quality filtering |
| `src/knowledge/guide-scraper.ts` | marathon-guide.com Playwright scraper |
| `scripts/scrape-rps.ts` | CLI: `npm run scrape:rps` |
| `scripts/scrape-reddit.ts` | CLI: `npm run scrape:reddit` / `npm run scrape:reddit -- --recent` |
| `scripts/scrape-guide.ts` | CLI: `npm run scrape:guide` |

## Pipeline Commands

Full refresh:
```
npm run scrape              # Fandom wiki (with quality fixes)
npm run scrape:rps          # Rock Paper Shotgun guides
npm run scrape:reddit       # r/Marathon top posts + comments
npm run scrape:guide        # marathon-guide.com
npm run generate-prompt     # Regenerate system prompt from all sources
```

Weekly incremental update:
```
npm run scrape -- --incremental      # Wiki changes only
npm run scrape:reddit -- --recent    # Past week's top posts
npm run generate-prompt              # Refresh system prompt
```

## Dependencies Added

- `playwright` — headless Chromium for marathon-guide.com scraping

## Known Limitations

- **marathon-guide.com scraper** extracts limited content because the React SPA renders navigation via client-side routing. Can be improved by reverse-engineering URL patterns or using Playwright click-through navigation.
- **Reddit rate limiting** — the JSON API returns 429 after ~100 rapid requests. The scraper now uses exponential backoff (30s, 60s, 90s) and skips after 3 retries. Full scrapes of 200 posts take ~10 minutes.
- **Reddit content quality** — while filtered by upvote score, some posts are memes, complaints, or fan art with limited game knowledge value. The score threshold (50+) filters most noise, but the community meta section in the system prompt is framed as opinion ("the community generally thinks...") rather than fact.
