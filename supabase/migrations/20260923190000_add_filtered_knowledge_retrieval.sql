-- Adds class-filtered hybrid retrieval: match_knowledge_chunks_by_type.
--
-- WHY A NEW FUNCTION. match_knowledge_chunks cuts each leg at 2 x match_count
-- over EVERY document class before returning. A caller that wants one class
-- cannot filter that output afterwards: when a larger class fills the window,
-- the smaller class has nothing left to keep. The filter has to be applied
-- before ranking, inside the function.
--
-- WHY THE CLASS IS MATERIALIZED FIRST. The vector leg of the existing function
-- is served by the HNSW index knowledge_chunks_embedding_idx. pgvector applies
-- a WHERE clause to an HNSW scan only after the index has produced its
-- hnsw.ef_search candidates (40 in production, iterative scan off), so a rare
-- class can come back short or empty even though matching rows exist. That is
-- the same starvation, moved into SQL. Ranking over a MATERIALIZED set of the
-- requested class cannot use the index, so the vector leg is an exact nearest-
-- neighbour ranking within the class. The class is bounded by the corpus
-- (hundreds to low thousands of rows), where an exact ranking is cheap.
--
-- WHY NOT OVERLOAD match_knowledge_chunks. Adding a parameter to the existing
-- name creates a second overload. A call naming only the original arguments
-- would then match both, and PostgREST would fail it as ambiguous — breaking
-- the deployed retrieval path the moment this migration applied. A distinct
-- name leaves every existing caller, grant and behaviour exactly as it is.
--
-- SEMANTICS. filter_document_types is required. A null or empty list matches
-- no rows (document_type = any(null) is never true): an empty filter is never
-- read as "no filter". The fusion, ranking and output columns are otherwise
-- identical to match_knowledge_chunks, so an unfiltered caller loses nothing by
-- the existence of this function.
--
-- ROLLBACK. The function holds no data and nothing depends on it:
--   drop function public.match_knowledge_chunks_by_type(vector, text, text[], integer, integer);
-- Deploy order: apply this migration BEFORE any caller passes a class filter.
-- Until then a filtered search logs the missing function and uses only its
-- class-filtered fallbacks; it never falls back to the unfiltered RPC.

do $$
begin
  if to_regprocedure('public.match_knowledge_chunks(vector, text, integer, integer)') is null then
    raise exception 'Precondition failed: public.match_knowledge_chunks(vector, text, integer, integer) is missing';
  end if;
  if exists (
    select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = 'match_knowledge_chunks_by_type'
  ) then
    raise exception 'Precondition failed: public.match_knowledge_chunks_by_type already exists';
  end if;
end
$$;

create function public.match_knowledge_chunks_by_type(
  query_embedding       vector(1536),
  query_keywords        text,
  filter_document_types text[],
  match_count           integer default 20,
  rrf_k                 integer default 60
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

  -- the requested classes only, materialized so neither leg can rank outside
  -- them and the vector leg cannot be served by the approximate HNSW scan
  with class_rows as materialized (
    select kc.id, kc.embedding, kc.fts
    from knowledge_chunks kc
    where kc.document_type = any(filter_document_types)
      and kc.classification_status != 'rejected'
  ),

  -- vector leg: exact cosine ranking within the class, top (match_count * 2)
  vec as (
    select
      c.id,
      row_number() over (order by c.embedding <=> query_embedding) as v_rank
    from class_rows c
    where c.embedding is not null
    order by c.embedding <=> query_embedding
    limit (match_count * 2)
  ),

  -- fts leg: websearch_to_tsquery for forgiving natural-language matching
  fts as (
    select
      c.id,
      row_number() over (
        order by ts_rank_cd(c.fts, websearch_to_tsquery('simple', query_keywords)) desc
      ) as f_rank
    from class_rows c
    where c.fts @@ websearch_to_tsquery('simple', query_keywords)
    order by ts_rank_cd(c.fts, websearch_to_tsquery('simple', query_keywords)) desc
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

-- Same boundary as match_knowledge_chunks after 20260727021800: executable by
-- the service role only. New functions are granted to PUBLIC by default, so the
-- revoke is required, not decorative.
revoke execute on function public.match_knowledge_chunks_by_type(vector, text, text[], integer, integer)
  from public, anon, authenticated;
grant execute on function public.match_knowledge_chunks_by_type(vector, text, text[], integer, integer)
  to service_role;

comment on function public.match_knowledge_chunks_by_type(vector, text, text[], integer, integer) is
  'Hybrid vector + FTS retrieval restricted to the given document types before ranking. '
  'Exact within-class vector ranking; a null or empty type list matches nothing.';
