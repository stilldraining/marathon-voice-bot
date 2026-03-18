---
name: supabase-best-practices
description: >-
  Supabase Postgres best practices for schema design, pgvector, indexing,
  connection management, and query optimization. Use when working with Supabase,
  writing PostgreSQL migrations, creating RPC functions, optimizing vector
  search, or reviewing database code in this project.
---

# Supabase Postgres Best Practices

Based on the [official Supabase Postgres skill](https://github.com/supabase/agent-skills)
with project-specific context.

## Project Context

This project uses Supabase as a **pgvector knowledge store** for a Discord voice bot.
There is no user auth — Supabase is accessed server-side only via the service role key.

### Current Schema

```sql
-- wiki_chunks: stores embedded wiki content for RAG retrieval
CREATE TABLE wiki_chunks (
  id          bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  content     text NOT NULL,
  embedding   vector(1536),
  metadata    jsonb NOT NULL DEFAULT '{}',
  created_at  timestamptz DEFAULT now()
);

CREATE INDEX ON wiki_chunks USING hnsw (embedding vector_cosine_ops);
```

Metadata fields: `source`, `title`, `section`, `url`, `revision_id`, `type`, `stability`, `content_hash`.

### Access Pattern

- **Scraper** (`npm run scrape`): batch upserts chunks + embeddings via service role client.
- **Retriever** (runtime): embeds query → calls `match_wiki_chunks` RPC → returns top-5 chunks.
- **Client**: always `createClient(url, serviceRoleKey)` — no anon client, no RLS needed.

## Project-Specific Rules

- No RLS policies needed — server-side only, service role key bypasses RLS.
- Always use `@supabase/supabase-js` with the service role key from `SUPABASE_SECRET_KEY`.
- After any schema change: migration → `supabase gen types` → verify TypeScript types compile.
- Supabase is optional — if env vars are missing, the bot falls back to static system prompt.

## pgvector Best Practices

- Use HNSW index over IVFFlat — better recall, no training step, works well under 1M rows.
- Use `vector_cosine_ops` for normalized embeddings (OpenAI embeddings are normalized).
- Set a similarity threshold (currently 0.5) to filter low-relevance results.
- Limit results (currently top-5) to control token usage in LLM context.
- Use RPC functions for vector search — avoids sending raw SQL from the client:

```sql
CREATE FUNCTION match_wiki_chunks(
  query_embedding vector(1536),
  match_threshold float DEFAULT 0.5,
  match_count int DEFAULT 5
) RETURNS TABLE (id bigint, content text, metadata jsonb, similarity float)
LANGUAGE sql STABLE
AS $$
  SELECT id, content, metadata,
         1 - (embedding <=> query_embedding) AS similarity
  FROM wiki_chunks
  WHERE 1 - (embedding <=> query_embedding) > match_threshold
  ORDER BY embedding <=> query_embedding
  LIMIT match_count;
$$;
```

## Rule Categories by Priority

| Priority | Category | Impact | Details |
|----------|----------|--------|---------|
| 1 | Query Performance | CRITICAL | [references.md > Query Performance](references.md#1-query-performance) |
| 2 | Connection Management | CRITICAL | [references.md > Connection Management](references.md#2-connection-management) |
| 3 | Schema Design | HIGH | [references.md > Schema Design](references.md#3-schema-design) |
| 4 | Data Access Patterns | MEDIUM | [references.md > Data Access](references.md#4-data-access-patterns) |
| 5 | Monitoring & Diagnostics | LOW-MEDIUM | [references.md > Monitoring](references.md#5-monitoring--diagnostics) |

## Quick Rules

### Query Performance (CRITICAL)

- Index every column used in WHERE, JOIN, and ORDER BY.
- Use composite indexes for multi-column filters (most selective column first).
- Use partial indexes for filtered subsets (`WHERE type = 'weapon'`).
- Use GIN indexes for JSONB queries on metadata.
- Validate with `EXPLAIN ANALYZE` — look for Seq Scan on large tables.

### Connection Management (CRITICAL)

- Use connection pooling (Supavisor) in production — direct connections exhaust RAM.
- Use **transaction mode** (default, best for most apps).
- Set idle connection timeout to prevent leaks.
- Use parameterized queries — never string interpolation.

### Schema Design (HIGH)

- Use `bigint generated always as identity` for sequential PKs.
- Use `timestamptz` for all timestamps (never `timestamp`).
- Use `text` over `varchar(n)` unless a hard length constraint is needed.
- Use `jsonb` over `json` (indexable, faster operators).
- Add NOT NULL + defaults wherever possible.
- Index all foreign key columns.
- Use lowercase `snake_case` for all identifiers.

## References

For detailed incorrect/correct SQL examples for every rule, see [references.md](references.md).

Source: [supabase/agent-skills](https://github.com/supabase/agent-skills) (MIT)
