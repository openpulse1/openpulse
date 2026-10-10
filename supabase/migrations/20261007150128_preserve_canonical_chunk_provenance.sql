-- Additive provenance storage. Existing rows remain explicitly without page references.
-- No document is ingested or backfilled by this migration.
begin;

create function public.valid_chunk_provenance(p jsonb, first_page integer, last_page integer)
returns boolean language plpgsql immutable security invoker set search_path = ''
as $$
declare
  s jsonb;
  previous_original integer := 0;
  previous_derivative integer := 0;
  words integer := 0;
  field text;
begin
  if p is null then return first_page is null and last_page is null; end if;
  if jsonb_typeof(p) <> 'object' or first_page is null or last_page is null then return false; end if;
  foreach field in array array['version','original_pages','derivative_pages','page_start','page_end',
    'derivative_page_start','derivative_page_end','word_start','word_end_exclusive'] loop
    if jsonb_typeof(p->field) is distinct from 'number' or not (p->>field) ~ '^[0-9]+$' then return false; end if;
  end loop;
  foreach field in array array['source_id','original_file','derivative_file','source_url','source_author'] loop
    if jsonb_typeof(p->field) is distinct from 'string' or length(btrim(p->>field)) = 0 then return false; end if;
  end loop;
  if not (p ?& array['version','source_id','manifest_sha256','original_sha256','original_file',
    'original_pages','derivative_sha256','derivative_file','derivative_pages','source_content_hash',
    'chunk_sha256','page_reference_basis','page_start','page_end','derivative_page_start',
    'source_url','source_author','publication_date','publication_date_state',
    'derivative_page_end','word_start','word_end_exclusive','source_spans','omissions','corrections_sha256','corrections'])
    or p->>'version' is distinct from '1'
    or p->>'page_reference_basis' is distinct from 'original_pdf_physical_page_1_based'
    or first_page < 1 or last_page < first_page
    or first_page is distinct from (p->>'page_start')::integer
    or last_page is distinct from (p->>'page_end')::integer
    or last_page > (p->>'original_pages')::integer
    or jsonb_typeof(p->'source_spans') is distinct from 'array'
    or jsonb_typeof(p->'omissions') is distinct from 'array'
    or length(p->>'source_id') = 0
    then return false; end if;
  if p->>'publication_date_state' = 'unknown' then
    if p->'publication_date' is distinct from 'null'::jsonb then return false; end if;
  elsif p->>'publication_date_state' = 'known' then
    if jsonb_typeof(p->'publication_date') is distinct from 'string'
      or not (p->>'publication_date') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then return false; end if;
    perform (p->>'publication_date')::date;
  else return false;
  end if;
  foreach s in array array[p->'manifest_sha256',p->'original_sha256',p->'derivative_sha256',
    p->'source_content_hash',p->'chunk_sha256',p->'corrections_sha256'] loop
    if jsonb_typeof(s) is distinct from 'string' or not (s #>> '{}') ~ '^[0-9a-f]{64}$' then return false; end if;
  end loop;
  if jsonb_array_length(p->'source_spans') = 0 then return false; end if;
  for s in select value from jsonb_array_elements(p->'source_spans') loop
    foreach field in array array['original_page','derivative_page','word_start','word_end_exclusive'] loop
      if jsonb_typeof(s->field) is distinct from 'number' or not (s->>field) ~ '^[0-9]+$' then return false; end if;
    end loop;
    if not (s ?& array['original_page','derivative_page','word_start','word_end_exclusive'])
      or (s->>'original_page')::integer <= previous_original
      or (s->>'derivative_page')::integer <= previous_derivative
      or (s->>'original_page')::integer > (p->>'original_pages')::integer
      or (s->>'derivative_page')::integer > (p->>'derivative_pages')::integer
      or (s->>'word_start')::integer < 0
      or (s->>'word_end_exclusive')::integer <= (s->>'word_start')::integer
      then return false; end if;
    previous_original := (s->>'original_page')::integer;
    previous_derivative := (s->>'derivative_page')::integer;
    words := words + (s->>'word_end_exclusive')::integer - (s->>'word_start')::integer;
  end loop;
  return coalesce(
    (p->'source_spans'->0->>'original_page')::integer = first_page
    and previous_original = last_page
    and (p->'source_spans'->0->>'derivative_page')::integer = (p->>'derivative_page_start')::integer
    and previous_derivative = (p->>'derivative_page_end')::integer
    and (p->>'word_start')::integer >= 0
    and words > 0 and words = (p->>'word_end_exclusive')::integer - (p->>'word_start')::integer,
    false);
exception when others then return false;
end;
$$;
revoke all on function public.valid_chunk_provenance(jsonb,integer,integer) from public, anon, authenticated;
grant execute on function public.valid_chunk_provenance(jsonb,integer,integer) to service_role;

alter table public.knowledge_ingestion_runs add column provenance_manifest_sha256 text
  check (provenance_manifest_sha256 ~ '^[0-9a-f]{64}$');
alter table public.knowledge_chunk_staging
  add column source_url text,
  add column source_author text,
  add column published_at timestamptz,
  add column page_start integer,
  add column page_end integer,
  add column source_provenance jsonb,
  add constraint staging_source_provenance_valid check
    (public.valid_chunk_provenance(source_provenance,page_start,page_end));
alter table public.knowledge_chunks
  add column page_start integer,
  add column page_end integer,
  add column source_provenance jsonb,
  add constraint knowledge_source_provenance_valid check
    (public.valid_chunk_provenance(source_provenance,page_start,page_end));

create or replace function public.promote_staged_document(p_run_id uuid)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_run public.knowledge_ingestion_runs;
  v_staged_count integer;
  v_max_index integer;
  v_min_index integer;
  v_distinct_hashes integer;
  v_replaced integer;
begin
  -- Serialise against any concurrent promotion of the same run.
  select * into v_run
  from public.knowledge_ingestion_runs
  where id = p_run_id
  for update;

  if not found then
    raise exception 'Promotion failed: ingestion run % does not exist', p_run_id
      using errcode = '55000';
  end if;

  -- Idempotency: replaying a completed promotion is a no-op, not an error.
  if v_run.state = 'promoted' then
    return jsonb_build_object(
      'run_id', v_run.id,
      'source_title', v_run.source_title,
      'promoted', false,
      'already_promoted', true,
      'chunks', v_run.expected_chunk_count
    );
  end if;

  if v_run.state not in ('staging', 'ready') then
    raise exception 'Promotion failed: run % is in state %, not staging or ready',
      p_run_id, v_run.state using errcode = '55000';
  end if;

  -- Second lock, on document identity, so two different runs targeting the
  -- same title cannot interleave their swaps.
  perform pg_advisory_xact_lock(hashtext(v_run.source_title));

  select count(*), min(chunk_index), max(chunk_index), count(distinct content_hash)
    into v_staged_count, v_min_index, v_max_index, v_distinct_hashes
  from public.knowledge_chunk_staging
  where ingestion_run_id = p_run_id;

  if v_staged_count = 0 then
    raise exception 'Promotion failed: run % has no staged chunks', p_run_id
      using errcode = '55000';
  end if;

  if v_staged_count <> v_run.expected_chunk_count then
    raise exception 'Promotion failed: run % staged % chunks, expected %',
      p_run_id, v_staged_count, v_run.expected_chunk_count using errcode = '55000';
  end if;

  -- Contiguity: indexes must cover exactly 0..n-1. The unique constraint rules
  -- out duplicates, so matching count and bounds proves no gaps.
  if v_min_index <> 0 or v_max_index <> v_staged_count - 1 then
    raise exception 'Promotion failed: run % indexes span %..% for % chunks (expected 0..%)',
      p_run_id, v_min_index, v_max_index, v_staged_count, v_staged_count - 1
      using errcode = '55000';
  end if;

  if v_staged_count > 500 then
    raise exception 'Promotion failed: run % exceeds the 500-chunk document ceiling', p_run_id
      using errcode = '55000';
  end if;

  -- A document whose chunks are all identical indicates a broken extraction
  -- that passed earlier gates; refuse rather than publish it.
  if v_staged_count > 1 and v_distinct_hashes = 1 then
    raise exception 'Promotion failed: run % staged % identical chunks',
      p_run_id, v_staged_count using errcode = '55000';
  end if;

  -- A reviewed run cannot silently promote unbound or mixed chunk provenance.
  if exists (
    select 1 from public.knowledge_chunk_staging s where s.ingestion_run_id = p_run_id
    and (
      (s.source_provenance is null) <> (v_run.provenance_manifest_sha256 is null)
      or (s.source_provenance is not null and (
        s.source_provenance->>'manifest_sha256' is distinct from v_run.provenance_manifest_sha256
        or s.source_provenance->>'derivative_sha256' is distinct from v_run.source_file_hash
        or s.source_provenance->>'derivative_file' is distinct from v_run.source_file_path
        or s.source_provenance->>'source_content_hash' is distinct from v_run.source_content_hash
        or s.source_provenance->>'chunk_sha256' is distinct from s.content_hash
        or s.content_hash is distinct from encode(sha256(convert_to(s.content, 'UTF8')), 'hex')
        or s.source_url is distinct from s.source_provenance->>'source_url'
        or s.source_author is distinct from s.source_provenance->>'source_author'
        or s.published_at is distinct from ((s.source_provenance->>'publication_date')::date::timestamp at time zone 'UTC')
        or nullif(btrim(s.source_url), '') is null
        or nullif(btrim(s.source_author), '') is null
      ))
    )
  ) then
    raise exception 'Promotion failed: reviewed provenance does not match run or content' using errcode = '55000';
  end if;

  -- Everything above passed. Only now is the previous version touched.
  delete from public.knowledge_chunks
  where source_title = v_run.source_title;
  get diagnostics v_replaced = row_count;

  insert into public.knowledge_chunks (
    source_title, title, document_type, institution, content, chunk_index,
    total_chunks, language, token_count, embedding, embedding_model_version,
    classification_status, content_hash, ingestion_source, ingestion_method,
    ingestion_batch_id, ingestion_version, source_document_version,
    source_url, source_author, published_at, page_start, page_end, source_provenance
  )
  select
    v_run.source_title, v_run.source_title, s.document_type, s.institution,
    s.content, s.chunk_index, v_staged_count, 'en', s.token_count, s.embedding,
    v_run.embedding_model_version, 'review', s.content_hash,
    -- ingestion_method is constrained to the transport vocabulary; this is an
    -- operator-run local ingestion, so 'manual' is the correct semantic value.
    -- Parser and chunker versions stay readable in ingestion_version, and the
    -- run row keeps them as separate columns.
    'openpulse_kb_library', 'manual', v_run.id,
    v_run.parser_version || '+' || v_run.chunker_version,
    v_run.source_content_hash,
    s.source_url, s.source_author, s.published_at, s.page_start, s.page_end, s.source_provenance
  from public.knowledge_chunk_staging s
  where s.ingestion_run_id = p_run_id
  order by s.chunk_index;

  update public.knowledge_ingestion_runs
  set state = 'promoted', promoted_at = now(), failure_reason = null
  where id = p_run_id;

  delete from public.knowledge_chunk_staging where ingestion_run_id = p_run_id;

  return jsonb_build_object(
    'run_id', v_run.id,
    'source_title', v_run.source_title,
    'promoted', true,
    'already_promoted', false,
    'chunks', v_staged_count,
    'replaced_chunks', v_replaced
  );
end;
$$;


-- Preserve the service-only execution boundary of atomic promotion.
revoke all on function public.promote_staged_document(uuid) from public, anon, authenticated;
grant execute on function public.promote_staged_document(uuid) to service_role;
commit;
