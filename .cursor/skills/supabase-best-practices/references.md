# Supabase Postgres Best Practices — Detailed Reference

Incorrect/correct SQL examples for each rule category.
Source: [supabase/agent-skills](https://github.com/supabase/agent-skills) (MIT)

---

## 1. Query Performance

### Missing Indexes (CRITICAL)

**Incorrect:**
```sql
select * from orders where customer_id = 123;
-- Seq Scan on orders (cost=0.00..25000.00)
```

**Correct:**
```sql
create index orders_customer_id_idx on orders (customer_id);
select * from orders where customer_id = 123;
-- Index Scan (cost=0.42..8.44)
```

### Composite Indexes

```sql
-- Most selective column first
create index idx_chunks_source_type on wiki_chunks
  using gin ((metadata->'source'), (metadata->'type'));
```

### Partial Indexes

```sql
-- Only index stable content for faster lookups
create index idx_stable_chunks on wiki_chunks
  using gin (metadata)
  where metadata->>'stability' = 'stable';
```

### Index Types

| Type | Use Case |
|------|----------|
| B-tree (default) | Equality, range, sorting |
| Hash | Equality-only lookups |
| GIN | JSONB, arrays, full-text search |
| GiST | Geometry, range types, full-text |
| BRIN | Large append-only tables (time-series) |
| HNSW | Vector similarity search (pgvector) |

### pgvector Index Guidance

```sql
-- HNSW: better recall, no training step, good under ~1M rows
create index on wiki_chunks using hnsw (embedding vector_cosine_ops);

-- IVFFlat: faster builds, needs training data, good for >1M rows
-- create index on wiki_chunks using ivfflat (embedding vector_cosine_ops) with (lists = 100);

-- Operator classes:
--   vector_cosine_ops  → 1 - (a <=> b)  — best for normalized embeddings (OpenAI)
--   vector_l2_ops      → ||a - b||       — Euclidean distance
--   vector_ip_ops      → a <#> b         — inner product
```

---

## 2. Connection Management

### Connection Pooling (CRITICAL)

**Incorrect:**
```sql
-- New connection per request: 500 users = 500 connections = crash
select count(*) from pg_stat_activity;  -- 487 connections!
```

**Correct:**
```sql
-- Use Supavisor/PgBouncer between app and database
-- 500 users share ~10 actual connections
-- Pool size: (CPU cores * 2) + spindle_count
```

Pool modes:
- **Transaction mode**: connection returned after each transaction (default, best for most apps)
- **Session mode**: connection held for entire session (needed for prepared statements, temp tables)

### Idle Timeout

```sql
-- Set statement timeout to prevent runaway queries
alter role app_user set statement_timeout = '30s';

-- Set idle-in-transaction timeout
alter role app_user set idle_in_transaction_session_timeout = '60s';
```

### Parameterized Queries

Always use parameterized queries — never string interpolation:

```sql
-- Incorrect
execute 'select * from users where name = ''' || user_input || '''';

-- Correct
prepare user_lookup (text) as select * from users where name = $1;
execute user_lookup('alice');
```

In `@supabase/supabase-js`, the client handles parameterization automatically via `.eq()`, `.match()`, and `.rpc()`.

---

## 3. Schema Design

### Primary Keys

```sql
-- Sequential (preferred for single DB)
create table wiki_chunks (
  id bigint generated always as identity primary key
);

-- UUIDv7 for distributed/exposed IDs (time-ordered, no fragmentation)
-- Avoid random UUIDv4 as PKs on large tables — causes index fragmentation
```

### Data Types

```sql
create table events (
  id bigint generated always as identity primary key,
  name text not null,                    -- text over varchar(n)
  occurred_at timestamptz not null,      -- timestamptz, never timestamp
  metadata jsonb default '{}'::jsonb,    -- jsonb over json
  amount numeric(12,2) not null,         -- numeric for money
  is_active boolean not null default true
);
```

### Constraints

```sql
create table products (
  id bigint generated always as identity primary key,
  name text not null,
  price numeric(10,2) not null check (price >= 0),
  status text not null default 'draft' check (status in ('draft', 'active', 'archived')),
  created_at timestamptz not null default now()
);
```

### Foreign Key Indexes

```sql
-- Always index FK columns — Postgres does NOT auto-index them
create table order_items (
  id bigint generated always as identity primary key,
  order_id bigint not null references orders(id) on delete cascade,
  product_id bigint not null references products(id) on delete restrict
);

create index order_items_order_id_idx on order_items (order_id);
create index order_items_product_id_idx on order_items (product_id);
```

### JSONB Indexing

```sql
-- GIN index for containment queries (@>, ?, ?|, ?& operators)
create index idx_chunks_metadata on wiki_chunks using gin (metadata);

-- For specific key lookups, use expression indexes
create index idx_chunks_source on wiki_chunks ((metadata->>'source'));
```

---

## 4. Data Access Patterns

### Batch Inserts

```sql
-- Single multi-row insert, not one-at-a-time
insert into wiki_chunks (content, embedding, metadata) values
  ('chunk 1 text', '[0.1, 0.2, ...]'::vector, '{"source":"fandom"}'::jsonb),
  ('chunk 2 text', '[0.3, 0.4, ...]'::vector, '{"source":"fandom"}'::jsonb);
```

In `@supabase/supabase-js`:
```typescript
// Batch upsert
await supabase.from('wiki_chunks').upsert(chunks, { onConflict: 'id' });
```

### Cursor Pagination (MEDIUM-HIGH)

**Incorrect (OFFSET — scans skipped rows):**
```sql
select * from wiki_chunks order by id limit 20 offset 199980;
-- Scans 200,000 rows!
```

**Correct (keyset — always O(1)):**
```sql
select * from wiki_chunks where id > 199980 order by id limit 20;
-- Uses index, same speed as page 1
```

### N+1 Prevention

```sql
-- Incorrect: 1 query + N queries
select * from orders where user_id = 1;
-- then for each order: select * from order_items where order_id = ?;

-- Correct: single JOIN
select o.*, oi.*
from orders o
join order_items oi on oi.order_id = o.id
where o.user_id = 1;
```

### Upsert Pattern

```sql
-- Insert or update based on unique constraint
insert into wiki_chunks (content, embedding, metadata)
values ($1, $2, $3)
on conflict (id) do update set
  content = excluded.content,
  embedding = excluded.embedding,
  metadata = excluded.metadata;
```

---

## 5. Monitoring & Diagnostics

### EXPLAIN ANALYZE

```sql
explain (analyze, buffers, format text)
select * from wiki_chunks
where 1 - (embedding <=> $1::vector) > 0.5
order by embedding <=> $1::vector
limit 5;
-- Look for: Seq Scan (bad), high actual rows vs estimated (bad)
```

### pg_stat_statements

```sql
-- Find slowest queries
select query, calls, mean_exec_time, total_exec_time
from pg_stat_statements
order by mean_exec_time desc
limit 10;
```

### Vacuum & Analyze

```sql
-- Check tables needing vacuum
select schemaname, relname, n_dead_tup, last_vacuum, last_autovacuum
from pg_stat_user_tables
where n_dead_tup > 1000
order by n_dead_tup desc;

-- Manual analyze after bulk operations (e.g. after scraping)
analyze wiki_chunks;
```
