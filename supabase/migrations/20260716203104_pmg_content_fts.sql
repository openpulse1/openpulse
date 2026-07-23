-- Full-text search support for pmg_content, mirroring the FTS pattern used
-- by knowledge_chunks. Depends on 20260714000001_pmg_content.sql.
-- Retrieval goes through match_pmg_content below because PostgREST cannot
-- order by ts_rank; the RPC mirrors the FTS leg of match_knowledge_chunks
-- (websearch_to_tsquery('simple', pre-extracted keywords), ts_rank_cd order).

ALTER TABLE pmg_content ADD COLUMN IF NOT EXISTS fts tsvector
  GENERATED ALWAYS AS (to_tsvector('simple',
    coalesce(title, '') || ' ' || coalesce(body, '') || ' ' ||
    coalesce(committee_name, ''))) STORED;

CREATE INDEX IF NOT EXISTS pmg_content_fts_idx ON pmg_content USING GIN(fts);

create or replace function public.match_pmg_content(
  query_keywords text,
  match_count    integer default 6
)
returns table(
  id                   uuid,
  pmg_id               text,
  content_type         text,
  title                text,
  body                 text,
  committee_name       text,
  is_premium_committee boolean,
  published_at         timestamptz,
  source_url           text,
  source_attribution   text,
  fts_rank             double precision
)
language sql
stable
set search_path to 'public'
as $function$

  select
    pc.id,
    pc.pmg_id,
    pc.content_type,
    pc.title,
    pc.body,
    pc.committee_name,
    pc.is_premium_committee,
    pc.published_at,
    pc.source_url,
    pc.source_attribution,
    ts_rank_cd(pc.fts, websearch_to_tsquery('simple', query_keywords))::double precision as fts_rank
  from pmg_content pc
  where pc.fts @@ websearch_to_tsquery('simple', query_keywords)
  order by
    ts_rank_cd(pc.fts, websearch_to_tsquery('simple', query_keywords)) desc,
    pc.published_at desc nulls last
  limit match_count;

$function$;
