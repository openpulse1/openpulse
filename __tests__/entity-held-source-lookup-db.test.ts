import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// Runs only in a throwaway Postgres container with no network. It never connects to Azure.
// ENTITY_HELD_SOURCE_DB_TEST=isolated-local npx vitest run __tests__/entity-held-source-lookup-db.test.ts
// Source tables are reduced to the columns the migrations read, with uuid primary keys as in
// production, and 50,000 rows each so the planner's choice is realistic.
const DOCKER = '/usr/bin/docker';
const enabled = process.env.ENTITY_HELD_SOURCE_DB_TEST === 'isolated-local';
const container = `openpulse-entity-held-source-${randomBytes(4).toString('hex')}`;
const root = join(__dirname, '..');
const read = (name: string) => readFileSync(join(root, 'supabase/migrations', name), 'utf8');
const ROWS = 50_000;

const run = (sql: string, role?: string) => spawnSync(DOCKER, ['exec', '-i', container, 'psql', '-X', '-qAt',
  '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1'],
{ input: (role ? `set role ${role};\n` : '') + sql, encoding: 'utf8' });
const psql = (sql: string, role?: string) => {
  const r = run(sql, role);
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
};
const failure = (sql: string, role?: string) => { const r = run(sql, role); return r.status === 0 ? 'NO_ERROR' : r.stderr; };

// The 20261106090000 definition, kept under another name to compare results with.
const oldFunction = () => {
  const text = read('20261106090000_entity_link_fixes.sql');
  const start = text.indexOf('create function public.entity_held_source_text');
  return text.slice(start, text.indexOf('end $$;', start) + 7)
    .replace('public.entity_held_source_text', 'public.entity_held_source_text_old');
};

describe.skipIf(!enabled)('entity held source lookup (isolated local Postgres)', { timeout: 180_000 }, () => {
  beforeAll(() => {
    execFileSync(DOCKER, ['run', '-d', '--rm', '--network', 'none', '--name', container,
      '--label', 'openpulse.entity-held-source-test=true', '--tmpfs', '/var/lib/postgresql/data',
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
      create table public.knowledge_chunks (id uuid not null, title text, content text not null,
        constraint knowledge_chunks_pkey primary key (id));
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
      -- Every 10th article is not RSS; some rows have empty text.
      insert into public.articles select md5(i::text)::uuid, 'Title ' || i,
        case when i % 97 = 0 then null else 'Body ' || i || ' Ms Adèle Witness testified before the commission.' end,
        case when i % 10 = 0 then 'twitter' else 'rss' end from generate_series(1, ${ROWS}) i;
      insert into public.knowledge_chunks select md5('k' || i)::uuid, 'Gazette ' || i,
        case when i % 89 = 0 then '' else 'Proclamation No. ' || i || ' of 2025' end from generate_series(1, ${ROWS}) i;
      insert into public.pmg_content select md5('p' || i)::uuid, case when i % 7 = 0 then null else 'Question ' || i end,
        'The Minister replied ' || i from generate_series(1, ${ROWS}) i;
      analyze public.articles; analyze public.knowledge_chunks; analyze public.pmg_content;`);
    psql(read('20261105090000_entity_matters.sql'));
    psql(read('20261105100000_entity_dependencies.sql'));
    psql(read('20261106090000_entity_link_fixes.sql'));
    psql(oldFunction());
    psql(read('20261107100000_entity_retraction_guards.sql'));
    psql(read('20261107110000_entity_matter_guards.sql'));
    psql(read('20261107140000_entity_held_source_lookup.sql'));
  }, 400_000);

  afterAll(() => { try { execFileSync(DOCKER, ['rm', '-f', container], { stdio: 'ignore' }); } catch { /* gone */ } }, 60_000);

  it('returns exactly what the old function returned for valid, missing, malformed and null ids', () => {
    const records = (prefix: string, n: number) => {
      const valid = psql(`select md5('${prefix}${n}')::uuid::text`);
      return [valid, valid.toUpperCase(), `{${valid}}`, valid.replace(/-/g, ''), `${valid}:1200`, ` ${valid}`,
        psql("select md5('missing')::uuid::text"), 'not-a-uuid', '', 'zzzzzzzz-zzzz-zzzz-zzzz-zzzzzzzzzzzz', null];
    };
    const rows: Array<[string, string | null]> = [];
    for (const n of [1, 10, 97, 89, 7, 12345, ROWS]) {
      for (const r of records('', n)) rows.push(['articles', r]);
      for (const r of records('k', n)) rows.push(['knowledge_chunks', r]);
      for (const r of records('p', n)) rows.push(['pmg_content', r]);
    }
    const sqlText = (r: string | null) => (r === null ? 'null' : "'" + r + "'");
    const values = rows.map(([t, r]) => `('${t}', ${sqlText(r)})`).join(',\n');
    const result = psql(`select count(*) || '/' || count(*) filter (where o is not distinct from n) || '/' || count(o)
      from (select public.entity_held_source_text_old(t, r) o, public.entity_held_source_text(t, r) n
        from (values ${values}) v(t, r)) x`).split('/');
    expect(result[0]).toBe(String(rows.length));
    expect(result[1]).toBe(String(rows.length)); // every pair identical
    expect(Number(result[2])).toBeGreaterThan(10); // and real text was found, not only nulls
  });

  it('raises the same coded error for an unsupported or null source table', () => {
    for (const identity of [`'fixture'`, 'null', `'Articles'`]) {
      expect(failure(`select public.entity_held_source_text_old(${identity}, 'x');`)).toContain('MATTER_PARTICIPANT_SOURCE_UNSUPPORTED');
      expect(failure(`select public.entity_held_source_text(${identity}, 'x');`)).toContain('MATTER_PARTICIPANT_SOURCE_UNSUPPORTED');
      expect(failure(`select public.entity_held_source_text(${identity}, null);`)).toContain('MATTER_PARTICIPANT_SOURCE_UNSUPPORTED');
    }
  });

  it('looks each source row up by its primary key index (old: sequential scan)', () => {
    // auto_explain shows the plan of the query run inside the plpgsql function.
    const plans = (fn: string, table: string, record: string) => run(`load 'auto_explain';
      set auto_explain.log_min_duration = 0; set auto_explain.log_nested_statements = on;
      set auto_explain.log_level = notice; set client_min_messages = notice;
      select public.${fn}('${table}', '${record}') is not null;`).stderr;
    for (const [table, prefix] of [['articles', ''], ['knowledge_chunks', 'k'], ['pmg_content', 'p']]) {
      const record = psql(`select md5('${prefix}4242')::uuid::text`);
      const now = plans('entity_held_source_text', table, record);
      const before = plans('entity_held_source_text_old', table, record);
      expect(now, now).toMatch(new RegExp(`Index Scan using ${table}_pkey on ${table}`));
      expect(now).not.toMatch(new RegExp(`Seq Scan on ${table}`));
      expect(before, before).toMatch(new RegExp(`Seq Scan on ${table}`));
      process.stdout.write(`${table}\n  new: ${now.match(/Index Scan[^\n]*/)?.[0]}\n  old: ${before.match(/Seq Scan[^\n]*/)?.[0]}\n`);
    }
  });

  it('keeps search_path, security invoker and the grants', () => {
    expect(psql(`select prosecdef || '|' || array_to_string(proconfig, ',') from pg_proc
      where oid = 'public.entity_held_source_text(text,text)'::regprocedure`)).toBe('false|search_path=pg_catalog, public');
    expect(failure(`select public.entity_held_source_text('articles', md5('1')::uuid::text);`, 'anon')).toContain('permission denied');
    expect(psql(`select public.entity_held_source_text('articles', md5('1')::uuid::text);`, 'service_role')).toBe('Title 1\n\nBody 1 Ms Adèle Witness testified before the commission.');
  });

  it('runs the rehearsal checks to completion against the migrated schema, and leaves nothing behind', () => {
    // Stand-ins for objects from migrations outside this schema (Task 1 person publication and
    // the retraction-aware evidence lookups); the checks only test that they exist.
    psql(`
      create function public.publish_person_identities(p jsonb) returns jsonb language sql as $$ select '{}'::jsonb $$;
      -- No person publication here, so readiness is absent (the checks derive that from receipts).
      create table public.entity_publication_receipts (id text primary key, manifest jsonb not null, publication_revision bigint);
      create function public.person_publication_readiness(p uuid, n int) returns jsonb language sql
        as $$ select '{"state": "absent", "diagnosticCount": 0, "registerDiagnosticCount": 0}'::jsonb $$;
      create function public.lookup_person_entity_evidence(k text[], l integer, c text) returns setof text language sql
        as $$ select 'entity_evidence_retractions'::text where false $$;
      create function public.lookup_nonperson_entity_evidence(k text[], l integer, c text) returns setof text language sql
        as $$ select 'entity_evidence_retractions'::text where false $$;
      insert into public.entities(id, name, slug, type) values ('00000000-0000-4000-8000-000000000001', 'Synthetic Person', 'synthetic-person', 'person');
      insert into public.entity_authority_bindings values ('${'a'.repeat(64)}', '${'b'.repeat(64)}', '00000000-0000-4000-8000-000000000001', 'v1');
      insert into public.entity_evidence_connections values ('${'d'.repeat(64)}', '${'b'.repeat(64)}', 'articles', md5('1')::uuid::text || ':40');`);
    const before = psql(`select (select count(*) from public.entities) || '/' || (select count(*) from public.entity_matter_anchors)
      || '/' || (select count(*) from public.entity_dependencies) || '/' || (select count(*) from public.entity_reevaluation_queue)`);
    const checks = readFileSync(join(root, 'scripts/entities/rehearsal-checks.sql'), 'utf8');
    const r = run(checks);
    expect(r.status, r.stderr).toBe(0);
    for (const line of ['task3 matters: owned anchor refused', 'matter guards: wrong anchor hash refused, anchor dependencies 2',
      'task4 participant dependencies: 3; wrong hash refused', 'task4 retraction: connection kept', 'all rehearsal checks passed']) {
      expect(r.stderr).toContain(line);
    }
    expect(psql(`select (select count(*) from public.entities) || '/' || (select count(*) from public.entity_matter_anchors)
      || '/' || (select count(*) from public.entity_dependencies) || '/' || (select count(*) from public.entity_reevaluation_queue)`)).toBe(before);
  });

  it('shows the previous rehearsal checks would now fail on their invented anchor source', () => {
    const previous = execFileSync('/usr/bin/git', ['-C', root, 'show', '9173ad9:scripts/entities/rehearsal-checks.sql'], { encoding: 'utf8' });
    expect(run(previous).stderr).toContain('MATTER_ANCHOR_SOURCE_UNSUPPORTED');
  });
});
