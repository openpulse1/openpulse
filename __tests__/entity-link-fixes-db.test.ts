import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// Runs only in a throwaway Postgres container with no network. It never connects to Azure.
// ENTITY_LINK_FIXES_DB_TEST=isolated-local npx vitest run __tests__/entity-link-fixes-db.test.ts
// Link and source tables are reduced to the columns the migrations read.
const DOCKER = '/usr/bin/docker';
const enabled = process.env.ENTITY_LINK_FIXES_DB_TEST === 'isolated-local';
const container = `openpulse-entity-fixes-${randomBytes(4).toString('hex')}`;
const read = (name: string) => readFileSync(join(__dirname, '../supabase/migrations', name), 'utf8');
const hex = (c: string) => c.repeat(64);
const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const PERSON = '00000000-0000-4000-8000-000000000001';
const BINDING = hex('b');
const ARTICLE = '10000000-0000-4000-8000-000000000001';
const SOCIAL = '10000000-0000-4000-8000-000000000002';
const CHUNK = '20000000-0000-4000-8000-000000000001';
const PMG = '30000000-0000-4000-8000-000000000001';
const TITLE = 'Commission hears evidence';
const CONTENT = 'Ms Adèle Witness testified before the commission on Tuesday about procurement.';
const ARTICLE_TEXT = `${TITLE}\n\n${CONTENT}`;
const CHUNK_TEXT = 'Proclamation No. 1 of 2025 establishes the commission.';
const PMG_TEXT = 'Question 101\n\nThe Minister replied to the question.';

const psql = (sql: string, role?: string) => execFileSync(DOCKER, ['exec', '-i', container, 'psql', '-X', '-qAt',
  '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1'],
{ input: (role ? `set role ${role};\n` : '') + sql, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
const failure = (sql: string, role?: string): string => {
  try { psql(sql, role); } catch (error) { return String((error as { stderr?: string }).stderr ?? error); }
  return 'NO_ERROR';
};
const lit = (value: unknown) => `'${JSON.stringify(value).replace(/'/g, "''")}'::jsonb`;
const q = (value: string) => `'${value.replace(/'/g, "''")}'`;

const anchor = { issuing_authority: 'Presidency', jurisdiction: 'national', record_type: 'commission',
  reference: 'Proclamation 1 of 2025', source_identity: 'knowledge_chunks', source_record_id: CHUNK, source_sha256: sha256(CHUNK_TEXT) };
const witness = (over: Record<string, unknown> = {}) => ({ entity_id: PERSON, role: 'witness', level: 'confirmed',
  source_identity: 'articles', source_record_id: ARTICLE, source_sha256: sha256(ARTICLE_TEXT),
  span_start: TITLE.length + 2 + 3, span_end: TITLE.length + 2 + 15, ...over });
const store = (participants: unknown[]) => `select public.store_matter(${lit({ name: 'Synthetic commission', anchors: [anchor], participants })});`;

describe.skipIf(!enabled)('entity link fixes (isolated local Postgres)', { timeout: 120_000 }, () => {
  beforeAll(() => {
    execFileSync(DOCKER, ['run', '-d', '--rm', '--network', 'none', '--name', container,
      '--label', 'openpulse.entity-fixes-test=true', '--tmpfs', '/var/lib/postgresql/data',
      '-e', 'POSTGRES_PASSWORD=local-only', 'postgres:17-alpine', '-c', 'fsync=off', '-c', 'synchronous_commit=off'],
    { stdio: 'ignore' });
    for (let i = 0; i < 240; i++) {
      try { execFileSync(DOCKER, ['exec', container, 'pg_isready', '-U', 'postgres', '-q'], { stdio: 'ignore' }); psql('select 1'); break; }
      catch { execFileSync('/usr/bin/sleep', ['1']); }
    }
    psql(`
      create role anon nologin; create role authenticated nologin; create role service_role nologin; -- as on Azure: no BYPASSRLS
      grant usage on schema public to service_role;
      create type public.entity_type as enum ('person', 'party', 'organization');
      create table public.entities (id uuid primary key default gen_random_uuid(), name text not null,
        slug text not null unique, type public.entity_type not null, keywords text[] not null default '{}',
        metadata jsonb default '{}', active boolean not null default true,
        created_at timestamptz not null default now(), updated_at timestamptz not null default now());
      create table public.articles (id uuid primary key, title text not null, content text, platform text);
      create table public.knowledge_chunks (id uuid primary key, title text, content text not null);
      create table public.pmg_content (id uuid primary key, title text, body text);
      create table public.entity_authority_bindings (id text primary key, identity_key text not null unique,
        entity_id uuid not null references public.entities(id), version_id text not null);
      create table public.entity_publication_binding_versions (publication_hash text not null,
        identity_key text not null references public.entity_authority_bindings(identity_key), version_id text not null,
        primary key (publication_hash, identity_key));
      create table public.entity_evidence_connections (id text primary key,
        identity_key text not null references public.entity_authority_bindings(identity_key),
        source_identity text not null, source_record_id text not null);
      grant select, insert on public.entities, public.entity_authority_bindings, public.entity_evidence_connections,
        public.entity_publication_binding_versions to service_role;
      grant select on public.articles, public.knowledge_chunks, public.pmg_content to service_role;
      insert into public.entities(id, name, slug, type) values ('${PERSON}', 'Synthetic Person', 'synthetic-person', 'person');
      insert into public.articles values (${q(ARTICLE)}, ${q(TITLE)}, ${q(CONTENT)}, 'rss'),
        (${q(SOCIAL)}, ${q(TITLE)}, ${q(CONTENT)}, 'twitter');
      insert into public.knowledge_chunks values (${q(CHUNK)}, 'Gazette title is not hashed', ${q(CHUNK_TEXT)});
      insert into public.pmg_content values (${q(PMG)}, 'Question 101', 'The Minister replied to the question.');
      -- Before the fix: a binding published twice and a windowed connection.
      insert into public.entity_authority_bindings values ('${hex('a')}', '${BINDING}', '${PERSON}', 'register-v1');
      insert into public.entity_evidence_connections values ('${hex('d')}', '${BINDING}', 'articles', '${ARTICLE}:1200');`);
    psql(read('20261105090000_entity_matters.sql'));
    psql(read('20261105100000_entity_dependencies.sql'));
    psql(`insert into public.entity_publication_binding_versions values ('${hex('1')}', '${BINDING}', 'register-v1'),
      ('${hex('2')}', '${BINDING}', 'register-v2');`);
    psql(read('20261106090000_entity_link_fixes.sql'));
  }, 300_000);

  afterAll(() => { try { execFileSync(DOCKER, ['rm', '-f', container], { stdio: 'ignore' }); } catch { /* gone */ } }, 60_000);

  it('makes a re-published binding depend on every publication, by backfill and for new ones', () => {
    const pubs = () => psql(`select string_agg(depends_on_id, ',' order by depends_on_id) from public.entity_dependencies
      where dependent_kind = 'authority_binding' and dependent_id = '${BINDING}' and depends_on_kind = 'publication'`);
    expect(pubs()).toBe('register-v1,register-v2');
    psql(`insert into public.entity_publication_binding_versions values ('${hex('3')}', '${BINDING}', 'register-v3');`, 'service_role');
    expect(pubs()).toBe('register-v1,register-v2,register-v3');
    expect(psql(`select count(*) from public.entity_dependents('publication', 'register-v2') where dependent_id = '${BINDING}'`)).toBe('1');
  });

  it('gives connections and participants on one source row the same source key', () => {
    expect(psql(`select public.entity_source_record_key('articles', '${ARTICLE}:1200')`)).toBe(`articles:${ARTICLE}`);
    expect(psql(`select public.entity_source_record_key('articles', '${ARTICLE}')`)).toBe(`articles:${ARTICLE}`);
    psql(`insert into public.entity_evidence_connections values ('${hex('e')}', '${BINDING}', 'articles', '${ARTICLE}:2400');`, 'service_role');
    psql(store([witness()]), 'service_role');
    expect(psql(`select string_agg(dependent_kind, ',' order by dependent_kind, dependent_id)
      from public.entity_dependents('source_record', 'articles:${ARTICLE}', 1)`))
      .toBe('evidence_connection,evidence_connection,matter_participant');
    expect(psql('select count(*) from public.entity_links_missing_dependencies')).toBe('0');
  });

  it('accepts a participant whose hash and span match the held source text', () => {
    const matter = psql(`select entity_id from public.entity_matter_anchors where reference = 'Proclamation 1 of 2025'`);
    expect(psql(`select count(*) from public.entity_matter_participants where matter_id = '${matter}'`)).toBe('1');
    const pmg = { ...witness(), source_identity: 'pmg_content', source_record_id: PMG, source_sha256: sha256(PMG_TEXT),
      level: 'probable', span_start: undefined, span_end: undefined };
    expect(psql(`select public.store_matter(${lit({ matter_id: matter, anchors: [anchor], participants: [pmg] })});`, 'service_role')).toBe(matter);
  });

  it('refuses participants whose source is missing, unsupported, mismatched or out of range', () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ source_sha256: hex('f') }, 'MATTER_PARTICIPANT_SOURCE_MISMATCH'],
      [{ source_record_id: '10000000-0000-4000-8000-0000000000ff' }, 'MATTER_PARTICIPANT_SOURCE_MISSING'],
      [{ source_record_id: SOCIAL }, 'MATTER_PARTICIPANT_SOURCE_MISSING'],
      [{ source_identity: 'fixture' }, 'MATTER_PARTICIPANT_SOURCE_UNSUPPORTED'],
      [{ source_record_id: `${ARTICLE}:1200` }, 'MATTER_PARTICIPANT_SOURCE_MISSING'],
      [{ span_start: undefined, span_end: undefined }, 'MATTER_PARTICIPANT_SPAN_REQUIRED'],
      [{ span_end: Array.from(ARTICLE_TEXT).length + 1 }, 'MATTER_PARTICIPANT_SPAN_INVALID'],
      [{ span_start: 20, span_end: 10 }, 'MATTER_PARTICIPANT_SPAN_INVALID'],
      [{ span_end: undefined }, 'MATTER_PARTICIPANT_SPAN_INVALID'],
    ];
    const before = psql('select count(*) from public.entity_matter_participants');
    for (const [over, code] of cases) {
      expect(failure(`select public.store_matter(${lit({ name: 'Bad', anchors: [{ ...anchor, reference: 'X 1' }], participants: [witness(over)] })});`, 'service_role'), code).toContain(code);
    }
    expect(psql('select count(*) from public.entity_matter_participants')).toBe(before);
  });

  it('counts span characters as the application does, including accented letters', () => {
    expect(psql(`select char_length(public.entity_held_source_text('articles', '${ARTICLE}'))`)).toBe(String(Array.from(ARTICLE_TEXT).length));
    expect(psql(`select encode(sha256(convert_to(public.entity_held_source_text('knowledge_chunks', '${CHUNK}'), 'UTF8')), 'hex')`)).toBe(sha256(CHUNK_TEXT));
  });

  it('keeps the new helpers closed to anon', () => {
    expect(failure(`select public.entity_held_source_text('articles', '${ARTICLE}');`, 'anon')).toContain('permission denied');
    expect(failure(store([witness()]), 'anon')).toContain('permission denied');
  });
});
