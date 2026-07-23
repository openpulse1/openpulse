-- Capture of the production hybrid retrieval function used by the Pulse agent.
-- Runs a vector leg (HNSW cosine) and an FTS leg (websearch_to_tsquery) and
-- fuses them with Reciprocal Rank Fusion (RRF). The function expects
-- pre-extracted keywords in `query_keywords` — raw natural-language questions
-- return zero FTS hits by design, so keywords must be extracted upstream.

create or replace function public.match_knowledge_chunks(
  query_embedding vector(1536),
  query_keywords  text,
  match_count     integer default 20,
  rrf_k           integer default 60
)
returns table(
  id                      uuid,
  source_title            text,
  document_type           text,
  content                 text,
  chunk_index             integer,
  institution             text,
  province_tags           text[],
  topic_tags              text[],
  embedding_model_version text,
  rrf_score               double precision,
  vector_rank             integer,
  fts_rank                integer,
  matched_by              text
)
language sql
stable
set search_path to 'public'
as $function$

  -- vector leg: cosine similarity, top (match_count * 2) candidates
  with vec as (
    select
      kc.id,
      row_number() over (order by kc.embedding <=> query_embedding) as v_rank
    from knowledge_chunks kc
    where kc.embedding is not null
      and kc.classification_status != 'rejected'
    order by kc.embedding <=> query_embedding
    limit (match_count * 2)
  ),

  -- fts leg: websearch_to_tsquery for forgiving natural-language matching
  fts as (
    select
      kc.id,
      row_number() over (
        order by ts_rank_cd(kc.fts, websearch_to_tsquery('simple', query_keywords)) desc
      ) as f_rank
    from knowledge_chunks kc
    where kc.fts @@ websearch_to_tsquery('simple', query_keywords)
      and kc.classification_status != 'rejected'
    order by ts_rank_cd(kc.fts, websearch_to_tsquery('simple', query_keywords)) desc
    limit (match_count * 2)
  ),

  -- reciprocal rank fusion: score = 1/(k+rank_vector) + 1/(k+rank_fts)
  fused as (
    select
      coalesce(vec.id, fts.id)                         as id,
      coalesce(vec.v_rank, (match_count * 2) + 1)::int as v_rank,
      coalesce(fts.f_rank, (match_count * 2) + 1)::int as f_rank,
      (1.0 / (rrf_k + coalesce(vec.v_rank, (match_count * 2) + 1)))
      + (1.0 / (rrf_k + coalesce(fts.f_rank, (match_count * 2) + 1))) as rrf_score,
      case
        when vec.id is not null and fts.id is not null then 'both'
        when vec.id is not null                        then 'vector'
        else                                                'fts'
      end as matched_by
    from vec
    full outer join fts on vec.id = fts.id
  )

  select
    kc.id,
    kc.source_title,
    kc.document_type,
    kc.content,
    kc.chunk_index,
    kc.institution,
    kc.province_tags,
    kc.topic_tags,
    kc.embedding_model_version,
    f.rrf_score,
    f.v_rank,
    f.f_rank,
    f.matched_by
  from fused f
  join knowledge_chunks kc on kc.id = f.id
  order by f.rrf_score desc
  limit match_count;

$function$;
