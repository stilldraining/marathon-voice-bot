import { log } from '../utils/logger';
import {
  Chunk, inferType, contentHash, makeChunks,
  embedChunks, upsertChunks, convertChunksToQA, MIN_CONTENT_LENGTH,
  ScraperEnv, createSupabaseClient,
} from './shared';

const SUBREDDIT = 'Marathon';
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) marathon-relay-bot/1.0';

const MIN_POST_SCORE = 50;
const MIN_COMMENT_SCORE = 10;
const MIN_TEXT_LENGTH = 100;
const MAX_COMMENTS_PER_POST = 10;
const RATE_LIMIT_MS = 1500;

interface RedditPost {
  id: string;
  title: string;
  selftext: string;
  score: number;
  url: string;
  permalink: string;
  created_utc: number;
  num_comments: number;
  link_flair_text?: string;
  is_self: boolean;
}

interface RedditComment {
  body: string;
  score: number;
  author: string;
}

const MAX_RETRIES = 3;

async function redditFetch(url: string, retryCount = 0): Promise<any> {
  const separator = url.includes('?') ? '&' : '?';
  const fullUrl = `${url}${separator}raw_json=1`;

  const res = await fetch(fullUrl, {
    headers: { 'User-Agent': USER_AGENT },
  });

  if (res.status === 429) {
    if (retryCount >= MAX_RETRIES) {
      log('reddit-scraper', `Rate limited ${MAX_RETRIES} times — skipping`);
      return null;
    }
    const waitMs = 30000 * (retryCount + 1);
    log('reddit-scraper', `Rate limited — waiting ${waitMs / 1000}s (retry ${retryCount + 1}/${MAX_RETRIES})`);
    await new Promise(r => setTimeout(r, waitMs));
    return redditFetch(url, retryCount + 1);
  }

  if (!res.ok) {
    throw new Error(`Reddit API error: ${res.status} ${res.statusText}`);
  }

  return res.json();
}

async function fetchTopPosts(timeFilter: string = 'all', limit: number = 100): Promise<RedditPost[]> {
  const posts: RedditPost[] = [];
  let after: string | null = null;
  const perPage = Math.min(limit, 100);
  let fetched = 0;

  while (fetched < limit) {
    let url = `https://www.reddit.com/r/${SUBREDDIT}/top.json?t=${timeFilter}&limit=${perPage}`;
    if (after) url += `&after=${after}`;

    const data = await redditFetch(url);
    const children = data?.data?.children ?? [];
    if (children.length === 0) break;

    for (const child of children) {
      const post = child.data as RedditPost;
      posts.push(post);
    }

    after = data.data?.after;
    fetched += children.length;

    if (!after) break;
    await new Promise(r => setTimeout(r, RATE_LIMIT_MS));
  }

  return posts;
}

async function fetchPostComments(postId: string): Promise<RedditComment[]> {
  const url = `https://www.reddit.com/r/${SUBREDDIT}/comments/${postId}.json?sort=top&limit=${MAX_COMMENTS_PER_POST}`;
  const data = await redditFetch(url);
  if (!data) return [];

  const comments: RedditComment[] = [];

  const commentListing = data?.[1]?.data?.children ?? [];
  for (const child of commentListing) {
    if (child.kind !== 't1') continue;
    const comment = child.data;
    if (comment.score >= MIN_COMMENT_SCORE && comment.body && comment.body.length >= 50) {
      comments.push({
        body: comment.body.replace(/\n{3,}/g, '\n\n').trim(),
        score: comment.score,
        author: comment.author,
      });
    }
  }

  return comments.sort((a, b) => b.score - a.score).slice(0, MAX_COMMENTS_PER_POST);
}

function isUsefulPost(post: RedditPost): boolean {
  if (post.score < MIN_POST_SCORE) return false;

  const hasText = post.is_self && post.selftext && post.selftext.length >= MIN_TEXT_LENGTH;
  const hasEnoughComments = post.num_comments >= 3;

  // Posts with substantial text are always useful
  if (hasText) return true;

  // Image/link posts with enough comments can still be useful (knowledge is in the comments)
  if (hasEnoughComments && post.score >= MIN_POST_SCORE * 2) return true;

  return false;
}

function buildPostDocument(post: RedditPost, comments: RedditComment[]): string {
  const parts: string[] = [];

  parts.push(post.title);

  if (post.link_flair_text) {
    parts.push(`[${post.link_flair_text}]`);
  }

  if (post.selftext && post.selftext.length > 30) {
    parts.push('');
    parts.push(post.selftext.replace(/\n{3,}/g, '\n\n'));
  }

  if (comments.length > 0) {
    parts.push('');
    parts.push('Top community responses:');
    for (const comment of comments) {
      const scoreLabel = comment.score >= 100 ? `[${comment.score} upvotes] ` : '';
      parts.push(`${scoreLabel}${comment.body}`);
    }
  }

  return parts.join('\n');
}

export async function scrapeReddit(
  env: ScraperEnv,
  options: { recent?: boolean; maxPosts?: number } = {},
): Promise<void> {
  const { recent = false, maxPosts = 200 } = options;
  const supabase = createSupabaseClient(env.supabaseUrl, env.supabaseKey);
  const allChunks: Chunk[] = [];
  const processedIds = new Set<string>();

  const timeFilters = recent ? ['week'] : ['all', 'month'];

  for (const timeFilter of timeFilters) {
    const postsPerFilter = recent ? 50 : Math.floor(maxPosts / timeFilters.length);
    log('reddit-scraper', `Fetching top/${timeFilter} posts (limit ${postsPerFilter})...`);

    const posts = await fetchTopPosts(timeFilter, postsPerFilter);
    log('reddit-scraper', `Got ${posts.length} posts from top/${timeFilter}`);

    const usefulPosts = posts.filter(isUsefulPost);
    log('reddit-scraper', `${usefulPosts.length} posts pass quality filter`);

    for (const post of usefulPosts) {
      if (processedIds.has(post.id)) continue;
      processedIds.add(post.id);

      const postHash = contentHash(post.permalink);
      const { data: existing } = await supabase
        .from('wiki_chunks')
        .select('id')
        .eq('metadata->>source', 'reddit')
        .eq('metadata->>content_hash', postHash)
        .limit(1);

      if (existing && existing.length > 0 && !recent) continue;

      await new Promise(r => setTimeout(r, RATE_LIMIT_MS));
      const comments = await fetchPostComments(post.id);
      const document = buildPostDocument(post, comments);

      if (document.length < MIN_TEXT_LENGTH) continue;

      const type = inferType(post.title);
      const url = `https://www.reddit.com${post.permalink}`;
      const section = post.link_flair_text || '';

      const chunks = makeChunks(document, post.title, section, 'reddit', url, type, {
        score: post.score,
        created_utc: post.created_utc,
        content_hash: postHash,
      });

      allChunks.push(...chunks);
      log('reddit-scraper', `  [${post.score}↑] ${post.title.slice(0, 60)}... → ${chunks.length} chunks`);
    }
  }

  log('reddit-scraper', `Total: ${allChunks.length} chunks`);

  if (allChunks.length === 0) {
    log('reddit-scraper', 'No chunks to embed');
    return;
  }

  log('reddit-scraper', 'Converting chunks to Q&A format...');
  const qaChunks = await convertChunksToQA(allChunks, env.openaiApiKey);

  log('reddit-scraper', 'Embedding chunks...');
  const embedded = await embedChunks(qaChunks, env.openaiApiKey);

  log('reddit-scraper', 'Upserting to Supabase...');
  const upserted = await upsertChunks(supabase, embedded);

  log('reddit-scraper', `Done: ${upserted} chunks upserted`);
}
