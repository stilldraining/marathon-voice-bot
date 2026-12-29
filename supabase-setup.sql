-- Run this once in the SQL editor of a NEW Supabase project to set up the knowledge layer.
-- It creates everything the bot uses: the knowledge chunks, the hybrid search and the
-- saved corrections. Safe to run again on a database this file set up.

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS wiki_chunks (
  id          bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  content     text NOT NULL,
  embedding   vector(1536),
  metadata    jsonb NOT NULL DEFAULT '{}',
  created_at  timestamptz DEFAULT now()
);

CREATE INDEX IF NOT EXISTS wiki_chunks_embedding_idx
  ON wiki_chunks
  USING hnsw (embedding vector_cosine_ops);

CREATE OR REPLACE FUNCTION match_wiki_chunks(
  query_embedding vector(1536),
  match_count int DEFAULT 5,
  match_threshold float DEFAULT 0.5
)
RETURNS TABLE (
  id bigint,
  content text,
  metadata jsonb,
  similarity float
)
LANGUAGE sql STABLE
AS $$
  SELECT id, content, metadata,
         1 - (embedding <=> query_embedding) AS similarity
  FROM wiki_chunks
  WHERE 1 - (embedding <=> query_embedding) > match_threshold
  ORDER BY embedding <=> query_embedding
  LIMIT match_count;
$$;

-- Full-text search column, kept up to date by Postgres.
ALTER TABLE wiki_chunks
  ADD COLUMN IF NOT EXISTS fts tsvector
  GENERATED ALWAYS AS (to_tsvector('english', content)) STORED;

CREATE INDEX IF NOT EXISTS wiki_chunks_fts_idx
  ON wiki_chunks
  USING gin (fts);

-- Hybrid search, called by src/knowledge/retriever.ts.
-- Ranks chunks by meaning (vectors) and by matching words (full text), then merges the two
-- lists with Reciprocal Rank Fusion. match_threshold is the lowest cosine similarity a
-- vector match may have. filter_type limits results to one metadata type; NULL means all.
CREATE OR REPLACE FUNCTION hybrid_search(
  query_text text,
  query_embedding vector(1536),
  match_count int DEFAULT 3,
  match_threshold float DEFAULT 0.3,
  filter_type text DEFAULT NULL
)
RETURNS TABLE (
  id bigint,
  content text,
  metadata jsonb,
  rrf_score float
)
LANGUAGE sql STABLE
AS $$
  WITH nearest AS (
    SELECT c.id, c.embedding <=> query_embedding AS distance
    FROM wiki_chunks c
    WHERE filter_type IS NULL OR c.metadata->>'type' = filter_type
    ORDER BY c.embedding <=> query_embedding
    LIMIT 20
  ),
  vector_results AS (
    SELECT n.id, row_number() OVER (ORDER BY n.distance) AS rank
    FROM nearest n
    WHERE 1 - n.distance > match_threshold
  ),
  text_results AS (
    SELECT c.id, row_number() OVER (ORDER BY ts_rank_cd(c.fts, q.query) DESC, c.id) AS rank
    FROM wiki_chunks c, plainto_tsquery('english', query_text) AS q(query)
    WHERE c.fts @@ q.query
      AND (filter_type IS NULL OR c.metadata->>'type' = filter_type)
    ORDER BY rank
    LIMIT 20
  ),
  merged AS (
    SELECT coalesce(v.id, t.id) AS id,
           coalesce(1.0 / (60 + v.rank), 0) + coalesce(1.0 / (60 + t.rank), 0) AS score
    FROM vector_results v
    FULL OUTER JOIN text_results t ON v.id = t.id
  )
  SELECT c.id, c.content, c.metadata, m.score::float AS rrf_score
  FROM merged m
  JOIN wiki_chunks c ON c.id = m.id
  ORDER BY m.score DESC, c.id
  LIMIT match_count;
$$;

-- Corrections the bot has checked against its own knowledge base.
-- Written by save_correction in src/pipeline/orchestrator.ts.
CREATE TABLE IF NOT EXISTS corrections (
  id               bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
  wrong_claim      text NOT NULL,
  verified_answer  text NOT NULL,
  source_query     text NOT NULL,
  created_at       timestamptz DEFAULT now()
);

CREATE INDEX IF NOT EXISTS corrections_created_at_idx
  ON corrections (created_at DESC);

-- Access: only the bot's secret key (service_role) can read or write.
-- With row level security on and no policies, every other key sees nothing.
ALTER TABLE wiki_chunks ENABLE ROW LEVEL SECURITY;
ALTER TABLE corrections ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON wiki_chunks, corrections TO service_role;
GRANT EXECUTE ON FUNCTION hybrid_search(text, vector, int, float, text) TO service_role;
