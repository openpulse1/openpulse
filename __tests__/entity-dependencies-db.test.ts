import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// Runs only in a throwaway Postgres container with no network. It never connects to Azure.
// ENTITY_DEPENDENCIES_DB_TEST=isolated-local npx vitest run __tests__/entity-dependencies-db.test.ts
// The link tables are reduced to the columns the migration reads; the rehearsal run at the
// founder gate exercises the real tables, writers and guards.
const DOCKER = '/usr/bin/docker';
const enabled = process.env.ENTITY_DEPENDENCIES_DB_TEST === 'isolated-local';
const container = `openpulse-entity-deps-${randomBytes(4).toString('hex')}`;
const read = (name: string) => readFileSync(join(__dirname, '../supabase/migrations', name), 'utf8');
const hex = (c: string) => c.repeat(64);
const PERSON = '00000000-0000-4000-8000-000000000001';
const BINDING = hex('b');
const CONNECTION = hex('c');
const OLD_CONNECTION = hex('d');

const psql = (sql: string, role?: string) => execFileSync(DOCKER, ['exec', '-i', container, 'psql', '-X', '-qAt',
  '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1'],
{ input: (role ? `set role ${role};\n` : '') + sql, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
const failure = (sql: string, role?: string): string => {
  try { psql(sql, role); } catch (error) { return String((error as { stderr?: string }).stderr ?? error); }
  return 'NO_ERROR';
};

describe.skipIf(!enabled)('entity dependency records (isolated local Postgres)', { timeout: 120_000 }, () => {
  beforeAll(() => {
    execFileSync(DOCKER, ['run', '-d', '--rm', '--network', 'none', '--name', container,
      '--label', 'openpulse.entity-deps-test=true', '--tmpfs', '/var/lib/postgresql/data',
      '-e', 'POSTGRES_PASSWORD=local-only', 'postgres:17-alpine', '-c', 'fsync=off', '-c', 'synchronous_commit=off'],
    { stdio: 'ignore' });
    for (let i = 0; i < 240; i++) {
      try { execFileSync(DOCKER, ['exec', container, 'pg_isready', '-U', 'postgres', '-q'], { stdio: 'ignore' }); psql('select 1'); break; }
      catch { execFileSync('/usr/bin/sleep', ['1']); }
    }
    psql(`
      create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
      grant usage on schema public to service_role;
      create type public.entity_type as enum ('person', 'party', 'organization');
      create table public.entities (id uuid primary key default gen_random_uuid(), name text not null,
        slug text not null unique, type public.entity_type not null, keywords text[] not null default '{}',
        metadata jsonb default '{}', active boolean not null default true,
        created_at timestamptz not null default now(), updated_at timestamptz not null default now());
      create table public.entity_authority_bindings (id text primary key, identity_key text not null unique,
        entity_id uuid not null references public.entities(id), version_id text not null);
      create table public.entity_evidence_connections (id text primary key,
        identity_key text not null references public.entity_authority_bindings(identity_key),
        source_identity text not null, source_record_id text not null);
      grant select, insert on public.entities, public.entity_authority_bindings, public.entity_evidence_connections to service_role;
      insert into public.entities(id, name, slug, type) values ('${PERSON}', 'Synthetic Person', 'synthetic-person', 'person');
      insert into public.entity_authority_bindings values ('${hex('a')}', '${BINDING}', '${PERSON}', 'register-v1');
      -- A connection that exists before the migration, to prove the backfill.
      insert into public.entity_evidence_connections values ('${OLD_CONNECTION}', '${BINDING}', 'articles', 'article-1');`);
    psql(read('20261105090000_entity_matters.sql'));
    psql(read('20261105100000_entity_dependencies.sql'));
  }, 300_000);

  afterAll(() => { try { execFileSync(DOCKER, ['rm', '-f', container], { stdio: 'ignore' }); } catch { /* gone */ } }, 60_000);

  it('backfills dependency rows for links that existed before the migration', () => {
    expect(psql('select count(*) from public.entity_links_missing_dependencies')).toBe('0');
    expect(psql(`select string_agg(depends_on_kind || '=' || depends_on_id, ',' order by depends_on_kind)
      from public.entity_dependencies where dependent_id = '${OLD_CONNECTION}'`))
      .toBe(`authority_binding=${BINDING},source_record=articles:article-1`);
  });

  it('records dependencies for every new connection and matter participant in the same transaction', () => {
    psql(`insert into public.entity_evidence_connections values ('${CONNECTION}', '${BINDING}', 'pmg_content', 'pmg-7');`, 'service_role');
    psql(`select public.store_matter('${JSON.stringify({
      name: 'Synthetic Commission', anchors: [{ issuing_authority: 'presidency', jurisdiction: 'national', record_type: 'commission',
        reference: 'Proclamation 1 of 2025', source_identity: 'fixture', source_record_id: 'gazette-1', source_sha256: hex('e') }],
      participants: [{ entity_id: PERSON, role: 'witness', level: 'confirmed', source_identity: 'knowledge_chunks',
        source_record_id: 'transcript-3', source_sha256: hex('f') }],
    })}'::jsonb);`, 'service_role');
    expect(psql('select count(*) from public.entity_links_missing_dependencies')).toBe('0');
    expect(psql("select count(*) from public.entity_dependencies where dependent_kind = 'matter_participant'")).toBe('3');
  });

  it('lists every dependant of an entity, transitively, with depth', () => {
    const rows = psql(`select dependent_kind || ':' || depth from public.entity_dependents('entity', '${PERSON}') order by 1`);
    expect(rows.split('\n')).toEqual(['authority_binding:1', 'evidence_connection:2', 'evidence_connection:2', 'matter_participant:1']);
  });

  it('is cycle-safe and bounded by depth', () => {
    psql(`insert into public.entity_dependencies values ('summary', 's1', 'evidence_connection', '${CONNECTION}'),
      ('fact', 'f1', 'evidence_connection', '${CONNECTION}');`, 'service_role');
    expect(psql(`select count(*) from public.entity_dependents('evidence_connection', '${CONNECTION}')`)).toBe('2');
    // A true cycle (binding x1 <-> connection e1) must terminate and list each record once.
    psql("insert into public.entity_dependencies values ('authority_binding', 'x1', 'evidence_connection', 'e1'), ('evidence_connection', 'e1', 'authority_binding', 'x1');", 'service_role');
    expect(psql("select dependent_kind || ':' || dependent_id || ':' || depth from public.entity_dependents('evidence_connection', 'e1')")).toBe('authority_binding:x1:1');
    expect(psql(`select count(*) from public.entity_dependents('entity', '${PERSON}', 1)`)).toBe('2');
  });

  it('refuses updates and deletes of dependency rows', () => {
    expect(failure("update public.entity_dependencies set depends_on_id = 'x';", 'service_role')).toMatch(/permission denied|APPEND_ONLY/);
    expect(failure('delete from public.entity_dependencies;')).toContain('ENTITY_DEPENDENCIES_APPEND_ONLY');
  });

  it('retracts a connection without deleting it and queues each dependant once', () => {
    expect(psql(`select public.retract_evidence_connection('${CONNECTION}', 'source corrected');`, 'service_role')).toBe('2');
    expect(psql(`select count(*) from public.entity_evidence_connections where id = '${CONNECTION}'`)).toBe('1');
    expect(psql(`select reason from public.entity_evidence_retractions where connection_id = '${CONNECTION}'`)).toBe('source corrected');
    expect(psql(`select string_agg(dependent_kind || ':' || dependent_id, ',' order by dependent_kind)
      from public.entity_reevaluation_queue where triggered_by_id = '${CONNECTION}' and resolved_at is null`)).toBe('fact:f1,summary:s1');
    expect(psql("select count(*) from public.entity_reevaluation_queue where reason not like 'needs_reevaluation:%'")).toBe('0');
    expect(psql(`select public.retract_evidence_connection('${CONNECTION}', 'again');`, 'service_role')).toBe('0');
    expect(psql('select count(*) from public.entity_reevaluation_queue')).toBe('2');
  });

  it('rejects a retraction without a reason or of an unknown connection, and is closed to anon', () => {
    expect(failure(`select public.retract_evidence_connection('${OLD_CONNECTION}', ' ');`, 'service_role')).toContain('RETRACTION_REASON_REQUIRED');
    expect(failure(`select public.retract_evidence_connection('${hex('9')}', 'x');`, 'service_role')).toContain('EVIDENCE_CONNECTION_NOT_FOUND');
    expect(failure(`select public.retract_evidence_connection('${OLD_CONNECTION}', 'x');`, 'anon')).toContain('permission denied');
  });
});
