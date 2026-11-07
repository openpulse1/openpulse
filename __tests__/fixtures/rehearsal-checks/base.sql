-- Reduced shapes of the pre-entity tables (the earlier migrations need PostGIS, which the
-- isolated test image lacks). Columns are those the entity migrations and checks read.
create role anon nologin; create role authenticated nologin; create role service_role nologin; -- as on Azure: no BYPASSRLS
create role openpulse_owner nologin;
create schema if not exists extensions;
grant usage on schema public to service_role;
create extension if not exists pgcrypto;
create extension if not exists pg_trgm;
create type public.entity_type as enum ('person', 'party', 'organization');
create table public.entities (id uuid primary key default gen_random_uuid(), name text not null,
  slug text not null unique, type public.entity_type not null, keywords text[] not null default '{}',
  metadata jsonb default '{}', active boolean not null default true,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now());
create table public.articles (id uuid primary key default gen_random_uuid(), url text, url_hash text, title text not null,
  content text, platform text, published_at timestamptz, created_at timestamptz default now(), source_name text, metadata jsonb default '{}');
create table public.knowledge_chunks (id uuid not null default gen_random_uuid(), title text, content text not null,
  source_url text, document_type text, metadata jsonb default '{}', created_at timestamptz default now(),
  constraint knowledge_chunks_pkey primary key (id));
create table public.pmg_content (id uuid primary key default gen_random_uuid(), pmg_id text, content_type text, title text, body text,
  published_at timestamptz, url text, created_at timestamptz default now());
grant select, insert on public.entities to service_role;
grant select on public.articles, public.knowledge_chunks, public.pmg_content to service_role;
