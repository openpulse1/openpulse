-- Capture of the production `knowledge_chunks` table as applied directly to the
-- production database during the 2026-07 infrastructure hardening session.
-- This migration documents existing production state so the repository stops
-- drifting from production. It is written idempotently and does not drop or
-- rebuild existing objects.

create extension if not exists vector;

create table if not exists public.knowledge_chunks (
  id                        uuid            not null default gen_random_uuid(),
  canonical_source_id       uuid,
  source_url                text,
  source_domain             text,
  source_title              text,
  source_author             text,
  source_reliability_score  numeric(3,2)    default 0.50,
  published_at              timestamptz,
  scraped_at                timestamptz     default now(),
  document_type             text            not null,
  institution               text,
  department                text,
  title                     text,
  content                   text            not null,
  summary                   text,
  language                  text            default 'en',
  chunk_index               integer         not null,
  total_chunks              integer         not null,
  token_count               integer,
  parent_document_id        uuid,
  entities                  text[]          default '{}'::text[],
  people_entities           text[]          default '{}'::text[],
  organization_entities     text[]          default '{}'::text[],
  political_party_entities  text[]          default '{}'::text[],
  province_tags             text[]          default '{}'::text[],
  municipality_tags         text[]          default '{}'::text[],
  ward_tags                 text[]          default '{}'::text[],
  latitude                  numeric,
  longitude                 numeric,
  geom                      geometry(Point, 4326),
  topic_tags                text[]          default '{}'::text[],
  political_confidence_score numeric(3,2)   default 0.00,
  classification_status     text            default 'review',
  event_date                timestamptz,
  fts                       tsvector,
  embedding                 vector(1536),
  ingestion_source          text,
  ingestion_method          text,
  ingestion_batch_id        uuid,
  ingestion_version         text,
  created_at                timestamptz     default now(),
  updated_at                timestamptz     default now(),
  embedding_model_version   text,
  content_hash              text,
  source_document_version   text,
  constraint knowledge_chunks_classification_status_check
    check (classification_status in ('accepted', 'rejected', 'review')),
  constraint knowledge_chunks_document_type_check
    check (document_type in (
      'article',
      'white_paper',
      'report',
      'speech',
      'press_release',
      'manifesto',
      'ruling',
      'parliamentary_record',
      'budget',
      'policy_document',
      'research_document',
      'legislation',
      'municipal_notice'
    )),
  constraint knowledge_chunks_ingestion_method_check
    check (ingestion_method in (
      'rss',
      'firecrawl',
      'manual',
      'youtube',
      'bluesky'
    )),
  constraint knowledge_chunks_pkey primary key (id)
);

alter table public.knowledge_chunks enable row level security;

-- Live RLS policy snapshot: no policies.
-- Live table grant snapshot (documented only; intentionally not recreated):
--   anon, authenticated, postgres, service_role: DELETE, INSERT, MAINTAIN,
--   REFERENCES, SELECT, TRIGGER, TRUNCATE, UPDATE.
-- Live function grant snapshot for `knowledge_chunks_fts_update()`:
--   PUBLIC, anon, authenticated, postgres, service_role: EXECUTE.
-- Phase C owns the intended least-privilege grant model.

-- Indexes (11 total, including the primary key):
--   HNSW vector cosine, GIN (fts + tag arrays), GiST geom, BTree lookups.
create index if not exists knowledge_chunks_embedding_idx
  on public.knowledge_chunks using hnsw (embedding vector_cosine_ops) with (m = '16', ef_construction = '64');
create index if not exists knowledge_chunks_fts_idx
  on public.knowledge_chunks using gin (fts);
create index if not exists knowledge_chunks_entities_idx
  on public.knowledge_chunks using gin (entities);
create index if not exists knowledge_chunks_province_idx
  on public.knowledge_chunks using gin (province_tags);
create index if not exists knowledge_chunks_municipality_idx
  on public.knowledge_chunks using gin (municipality_tags);
create index if not exists knowledge_chunks_topic_tags_idx
  on public.knowledge_chunks using gin (topic_tags);
create index if not exists knowledge_chunks_geom_idx
  on public.knowledge_chunks using gist (geom);
create index if not exists knowledge_chunks_classification_idx
  on public.knowledge_chunks using btree (classification_status);
create index if not exists knowledge_chunks_published_at_idx
  on public.knowledge_chunks using btree (published_at);
create index if not exists knowledge_chunks_source_domain_idx
  on public.knowledge_chunks using btree (source_domain);

-- FTS + geometry maintenance trigger: rebuilds the `fts` tsvector and derives
-- `geom` from latitude/longitude on every insert/update.
create or replace function public.knowledge_chunks_fts_update()
returns trigger
language plpgsql
as $function$
begin
    new.fts :=
        to_tsvector(
            'simple',
            coalesce(new.title, '') || ' ' ||
            coalesce(new.summary, '') || ' ' ||
            coalesce(new.content, '') || ' ' ||
            coalesce(array_to_string(new.entities, ' '), '') || ' ' ||
            coalesce(array_to_string(new.topic_tags, ' '), '') || ' ' ||
            coalesce(new.institution, '')
        );
    if new.latitude is not null and new.longitude is not null then
        new.geom := ST_SetSRID(ST_MakePoint(new.longitude, new.latitude), 4326);
    end if;
    return new;
end
$function$;

drop trigger if exists knowledge_chunks_fts_trigger on public.knowledge_chunks;
create trigger knowledge_chunks_fts_trigger
  before insert or update on public.knowledge_chunks
  for each row execute function public.knowledge_chunks_fts_update();
