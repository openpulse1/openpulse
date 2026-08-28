-- Canonical document ingestion: immutable staging plus atomic promotion.
--
-- The existing ingestion path deletes a document's chunks and then inserts the
-- replacement in batches. A failure between those steps leaves the document
-- partially written and the previous version already destroyed, which is how
-- eight party manifestos came to hold a fraction of their text.
--
-- This migration adds a staging area and a promotion function. A run stages a
-- complete document, every invariant is checked while the old rows are still
-- intact, and the swap happens inside one transaction. Any failure raises, the
-- transaction rolls back, and the previous document survives untouched.
--
-- This migration creates structures only. It moves no data and promotes nothing.

-- ---------------------------------------------------------------------------
-- Preconditions
-- ---------------------------------------------------------------------------
do $$
begin
  if to_regclass('public.knowledge_chunks') is null then
    raise exception 'Precondition failed: public.knowledge_chunks is missing'
      using errcode = '55000';
  end if;

  -- Staging mirrors the production embedding type exactly; a mismatch would
  -- surface only at promotion time, which is precisely too late.
  if not exists (
    select 1
    from pg_attribute a
    where a.attrelid = 'public.knowledge_chunks'::regclass
      and a.attname = 'embedding'
      and format_type(a.atttypid, a.atttypmod) = 'vector(1536)'
  ) then
    raise exception 'Precondition failed: knowledge_chunks.embedding is not vector(1536)'
      using errcode = '55000';
  end if;

  -- Promotion writes ingestion_method and document_type; both are constrained
  -- in production, so a drift here must stop the migration rather than surface
  -- as a failed promotion later.
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.knowledge_chunks'::regclass
      and conname = 'knowledge_chunks_ingestion_method_check'
      and pg_get_constraintdef(oid) like '%''manual''%'
  ) then
    raise exception 'Precondition failed: knowledge_chunks_ingestion_method_check missing or no longer allows manual'
      using errcode = '55000';
  end if;

  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.knowledge_chunks'::regclass
      and conname = 'knowledge_chunks_document_type_check'
  ) then
    raise exception 'Precondition failed: knowledge_chunks_document_type_check is missing'
      using errcode = '55000';
  end if;

  if to_regclass('public.knowledge_ingestion_runs') is not null
     or to_regclass('public.knowledge_chunk_staging') is not null then
    raise exception 'Precondition failed: staging structures already exist'
      using errcode = '55000';
  end if;

  -- Both functions below are created, not replaced. If a function of either
  -- signature already exists it belongs to something this migration does not
  -- know about, and silently overwriting it would destroy that definition with
  -- no record of what was lost.
  if to_regprocedure('public.promote_staged_document(uuid)') is not null then
    raise exception 'Precondition failed: public.promote_staged_document(uuid) already exists'
      using errcode = '55000';
  end if;

  if to_regprocedure('public.abandon_stale_ingestion_runs(interval)') is not null then
    raise exception 'Precondition failed: public.abandon_stale_ingestion_runs(interval) already exists'
      using errcode = '55000';
  end if;
end;
$$;

-- ---------------------------------------------------------------------------
-- Run header: one row per attempt to publish one document version
-- ---------------------------------------------------------------------------
create table public.knowledge_ingestion_runs (
  id uuid primary key default gen_random_uuid(),
  source_title text not null,
  source_path text,
  -- Identity of the approved binary artifact, verified before parsing.
  source_root text not null,
  source_file_path text not null,
  source_file_hash text not null,
  -- Hash of the normalised extracted text, not the file.
  source_content_hash text not null,
  expected_chunk_count integer not null,
  parser_version text not null,
  chunker_version text not null,
  embedding_model_version text not null,
  state text not null default 'staging',
  failure_reason text,
  created_at timestamptz not null default now(),
  promoted_at timestamptz,
  constraint knowledge_ingestion_runs_state_check
    check (state in ('staging', 'ready', 'promoted', 'failed', 'abandoned')),
  constraint knowledge_ingestion_runs_expected_positive
    check (expected_chunk_count > 0),
  -- 500 is the enforced per-document ceiling; staging refuses to hold more so
  -- an oversized document cannot reach promotion at all.
  constraint knowledge_ingestion_runs_expected_bounded
    check (expected_chunk_count <= 500),
  constraint knowledge_ingestion_runs_promoted_at_consistent
    check ((state = 'promoted') = (promoted_at is not null)),
  -- Only the two approved library roots may ever be recorded.
  constraint knowledge_ingestion_runs_source_root_check
    check (source_root in ('library', 'repaired')),
  constraint knowledge_ingestion_runs_source_file_hash_format
    check (source_file_hash ~ '^[0-9a-f]{64}$'),
  constraint knowledge_ingestion_runs_source_file_path_present
    check (length(btrim(source_file_path)) > 0)
);

-- At most one live run per document. Two concurrent stagings of the same title
-- cannot both be in flight, so promotion never races itself.
create unique index knowledge_ingestion_runs_one_active_per_title
  on public.knowledge_ingestion_runs (source_title)
  where state in ('staging', 'ready');

create index knowledge_ingestion_runs_state_idx
  on public.knowledge_ingestion_runs (state, created_at);

-- ---------------------------------------------------------------------------
-- Staged chunks
-- ---------------------------------------------------------------------------
create table public.knowledge_chunk_staging (
  id uuid primary key default gen_random_uuid(),
  ingestion_run_id uuid not null
    references public.knowledge_ingestion_runs (id) on delete cascade,
  chunk_index integer not null,
  content text not null,
  content_hash text not null,
  embedding vector(1536) not null,
  token_count integer,
  document_type text not null,
  institution text,
  created_at timestamptz not null default now(),
  -- Mirrors knowledge_chunks_document_type_check exactly. An unmapped register
  -- class is rejected when it is staged, not when it is promoted.
  constraint knowledge_chunk_staging_document_type_check check (
    document_type = any (array[
      'article', 'white_paper', 'report', 'speech', 'press_release', 'manifesto',
      'ruling', 'parliamentary_record', 'budget', 'policy_document',
      'research_document', 'legislation', 'municipal_notice'
    ])
  ),
  constraint knowledge_chunk_staging_index_non_negative check (chunk_index >= 0),
  constraint knowledge_chunk_staging_content_present check (length(btrim(content)) > 0),
  -- Duplicate indexes within a run are structurally impossible.
  constraint knowledge_chunk_staging_unique_index unique (ingestion_run_id, chunk_index)
);

create index knowledge_chunk_staging_run_idx
  on public.knowledge_chunk_staging (ingestion_run_id, chunk_index);

-- ---------------------------------------------------------------------------
-- Security boundary.
--
-- Browser isolation matches knowledge_chunks: RLS on, zero policies, and no
-- grant of any kind to anon or authenticated.
--
-- service_role access is deliberately NARROWER than on knowledge_chunks. This
-- is not an oversight and the two are not meant to be identical.
--
-- Production carries a default ACL — `alter default privileges for role postgres
-- in schema public grant all on tables to service_role` — so every newly created
-- table in this schema arrives with service_role=arwdDxtm already granted: the
-- four CRUD privileges plus TRUNCATE, REFERENCES, TRIGGER and (PostgreSQL 17)
-- MAINTAIN. A bare `grant select, insert, update, delete` is additive and would
-- leave all four extras in place.
--
-- Staging holds unpublished document text on its way into production. It needs
-- ordinary row access and nothing else: no ability to TRUNCATE a run mid-flight,
-- to attach foreign keys or triggers, or to run maintenance commands. So the
-- inherited grant is revoked in full first, then exactly CRUD is granted back.
-- ---------------------------------------------------------------------------
alter table public.knowledge_ingestion_runs enable row level security;
alter table public.knowledge_chunk_staging enable row level security;

revoke all on public.knowledge_ingestion_runs from public, anon, authenticated;
revoke all on public.knowledge_chunk_staging from public, anon, authenticated;

-- Strip the inherited default-ACL grant before re-granting least privilege.
revoke all on public.knowledge_ingestion_runs from service_role;
revoke all on public.knowledge_chunk_staging from service_role;

grant select, insert, update, delete on public.knowledge_ingestion_runs to service_role;
grant select, insert, update, delete on public.knowledge_chunk_staging to service_role;

-- ---------------------------------------------------------------------------
-- Atomic promotion
--
-- Runs entirely inside the caller's transaction. Every validation happens
-- before the delete, so a raise anywhere unwinds the whole swap and leaves the
-- previous document intact.
-- ---------------------------------------------------------------------------
create function public.promote_staged_document(p_run_id uuid)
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

  -- Everything above passed. Only now is the previous version touched.
  delete from public.knowledge_chunks
  where source_title = v_run.source_title;
  get diagnostics v_replaced = row_count;

  insert into public.knowledge_chunks (
    source_title, title, document_type, institution, content, chunk_index,
    total_chunks, language, token_count, embedding, embedding_model_version,
    classification_status, content_hash, ingestion_source, ingestion_method,
    ingestion_batch_id, ingestion_version, source_document_version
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
    v_run.source_content_hash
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

-- ---------------------------------------------------------------------------
-- Stale run cleanup.
--
-- Abandons live runs that never completed, and clears staged rows left behind
-- by runs that failed. Failed run headers are deliberately preserved: they are
-- the audit record of what went wrong. knowledge_chunks is never touched.
-- ---------------------------------------------------------------------------
create function public.abandon_stale_ingestion_runs(p_older_than interval default interval '24 hours')
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_abandoned integer;
  v_staging_cleared integer;
begin
  -- A null, zero or negative age would make now() - p_older_than land at or
  -- after now(), so every live run would match and be abandoned along with its
  -- staged rows. Reject the argument before a single row is examined.
  if p_older_than is null then
    raise exception 'abandon_stale_ingestion_runs: p_older_than must not be null'
      using errcode = '22023';
  end if;

  if p_older_than <= interval '0' then
    raise exception 'abandon_stale_ingestion_runs: p_older_than must be positive, got %', p_older_than
      using errcode = '22023';
  end if;

  update public.knowledge_ingestion_runs
  set state = 'abandoned',
      failure_reason = coalesce(failure_reason, 'abandoned as stale')
  where state in ('staging', 'ready')
    and created_at < now() - p_older_than;
  get diagnostics v_abandoned = row_count;

  -- Abandoned runs and old failed runs both leave staging rows behind. The
  -- failed header survives; only its staged chunks are removed.
  delete from public.knowledge_chunk_staging s
  using public.knowledge_ingestion_runs r
  where s.ingestion_run_id = r.id
    and (
      r.state = 'abandoned'
      or (r.state = 'failed' and r.created_at < now() - p_older_than)
    );
  get diagnostics v_staging_cleared = row_count;

  return jsonb_build_object(
    'abandoned_runs', v_abandoned,
    'staging_rows_cleared', v_staging_cleared
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- Execution boundary: service role only, never browser roles.
-- ---------------------------------------------------------------------------
revoke execute on function public.promote_staged_document(uuid) from public, anon, authenticated;
grant execute on function public.promote_staged_document(uuid) to service_role;

revoke execute on function public.abandon_stale_ingestion_runs(interval) from public, anon, authenticated;
grant execute on function public.abandon_stale_ingestion_runs(interval) to service_role;

-- ---------------------------------------------------------------------------
-- Rollback
--
-- Drop order matters. knowledge_chunk_staging holds the foreign key to
-- knowledge_ingestion_runs, so staging is dropped FIRST. The ON DELETE CASCADE
-- on that key cascades row deletion only — it does not drop the dependent
-- table — so dropping runs first fails on the still-existing constraint.
--
--   drop function public.abandon_stale_ingestion_runs(interval);
--   drop function public.promote_staged_document(uuid);
--   drop table    public.knowledge_chunk_staging;   -- references runs, goes first
--   drop table    public.knowledge_ingestion_runs;
--
-- Rollback is NOT safe at any point. It is permitted only while all three of
-- the following hold:
--
--   * no row exists in knowledge_ingestion_runs;
--   * no row exists in knowledge_chunk_staging;
--   * no promoted chunk references an ingestion run — that is, no row in
--     knowledge_chunks carries an ingestion_batch_id matching a run, or
--     ingestion_version = 'pdf_parse_v1+chunk_text_v1'.
--
-- Once a promotion has run, dropping these objects orphans the audit trail:
-- promoted rows are ordinary knowledge_chunks and survive the drop, but the run
-- they point to via ingestion_batch_id no longer exists, so their provenance
-- becomes unresolvable. Verify the three conditions and abort if any fails.
-- ---------------------------------------------------------------------------
