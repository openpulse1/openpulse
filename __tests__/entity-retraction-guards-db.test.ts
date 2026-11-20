import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// Runs only in a throwaway Postgres container with no network. It never connects to Azure.
// ENTITY_RETRACTION_GUARDS_DB_TEST=isolated-local npx vitest run __tests__/entity-retraction-guards-db.test.ts
// Link and source tables are reduced to the columns the migrations read. service_role has
// no BYPASSRLS, as on Azure.
const DOCKER = '/usr/bin/docker';
const enabled = process.env.ENTITY_RETRACTION_GUARDS_DB_TEST === 'isolated-local';
const container = `openpulse-entity-retraction-${randomBytes(4).toString('hex')}`;
const read = (name: string) => readFileSync(join(__dirname, '../supabase/migrations', name), 'utf8');
// Set to an earlier copy of 20261107100000 to show which interleavings it fails.
const GUARDS = process.env.RETRACTION_GUARDS_MIGRATION_FILE;
const RUNNER = join(__dirname, '../scripts/entities/rehearsal-migrate.sh');
const hex = (c: string) => c.repeat(64);
const PERSON = '00000000-0000-4000-8000-000000000001';
const BINDING = hex('b');
const PRE = hex('1'); // retracted by a direct insert before the migration
const DIRECT = hex('2');
const LATE = hex('3');
const WIDE = hex('4');
const DEEP = hex('5');
const PLAIN = hex('6');
const RACE = hex('7');
const MISSED = hex('8');
const CHAIN = hex('c'); // N2 forward
const CHAIN2 = hex('d'); // N2 reverse
const MARKED = hex('e'); // N5
const MIGRATING = hex('f'); // N6
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const settle = <T>(p: Promise<T>) => p.then((value) => ({ ok: true as const, value, at: Date.now() }),
  (error: Error) => ({ ok: false as const, error: String(error.message), at: Date.now() }));

const psqlArgs = ['exec', '-i', container, 'psql', '-X', '-qAt', '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1'];
const psql = (sql: string, role?: string) => execFileSync(DOCKER, psqlArgs,
  { input: (role ? `set role ${role};\n` : '') + sql, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
const failure = (sql: string, role?: string): string => {
  try { psql(sql, role); } catch (error) { return String((error as { stderr?: string }).stderr ?? error); }
  return 'NO_ERROR';
};
const psqlAsync = (sql: string, role?: string) => new Promise<string>((resolve, reject) => {
  const child = spawn(DOCKER, psqlArgs, { stdio: ['pipe', 'pipe', 'pipe'] });
  let out = ''; let err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  child.on('close', (code) => (code === 0 ? resolve(out.trim()) : reject(new Error(err))));
  child.stdin.end((role ? `set role ${role};\n` : '') + sql);
});
const connection = (id: string) => `insert into public.entity_evidence_connections values ('${id}', '${BINDING}', 'articles', '${id.slice(0, 8)}:10');`;
const queued = (id: string) => psql(`select string_agg(dependent_kind || ':' || dependent_id, ',' order by dependent_kind, dependent_id)
  from public.entity_reevaluation_queue where triggered_by_kind = 'evidence_connection' and triggered_by_id = '${id}'`);
const queuedCount = (id: string) => psql(`select count(*) from public.entity_reevaluation_queue
  where triggered_by_kind = 'evidence_connection' and triggered_by_id = '${id}'`);

describe.skipIf(!enabled)('entity retraction guards (isolated local Postgres)', { timeout: 180_000 }, () => {
  beforeAll(() => {
    execFileSync(DOCKER, ['run', '-d', '--rm', '--network', 'none', '--name', container,
      '--label', 'openpulse.entity-retraction-test=true', '--tmpfs', '/var/lib/postgresql/data',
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
      insert into public.entity_authority_bindings values ('${hex('a')}', '${BINDING}', '${PERSON}', 'register-v1');`);
    psql(read('20261105090000_entity_matters.sql'));
    psql(read('20261105100000_entity_dependencies.sql'));
    psql(read('20261106090000_entity_link_fixes.sql'));
    // The defect as it stood: a marker written directly queues nothing.
    psql(`${connection(PRE)} insert into public.entity_dependencies values ('fact', 'pre-f1', 'evidence_connection', '${PRE}'),
      ('authority_binding', 'pre-x1', 'evidence_connection', '${PRE}'), ('summary', 'pre-s1', 'authority_binding', 'pre-x1');
      insert into public.entity_evidence_retractions(connection_id, reason) values ('${PRE}', 'direct before fix');`, 'service_role');
    if (psql(`select count(*) from public.entity_reevaluation_queue`) !== '0') throw new Error('expected the pre-fix defect');
    psql(GUARDS ? readFileSync(GUARDS, 'utf8') : read('20261107100000_entity_retraction_guards.sql'));
  }, 300_000);

  afterAll(() => { try { execFileSync(DOCKER, ['rm', '-f', container], { stdio: 'ignore' }); } catch { /* gone */ } }, 60_000);

  it('reconciles markers written before the migration', () => {
    expect(queued(PRE)).toBe('authority_binding:pre-x1,fact:pre-f1,summary:pre-s1');
    expect(psql(`select distinct reason from public.entity_reevaluation_queue where triggered_by_id = '${PRE}'`))
      .toBe('needs_reevaluation: direct before fix');
  });

  it('queues every dependant, transitively, when a marker is inserted directly', () => {
    psql(`${connection(DIRECT)} insert into public.entity_dependencies values ('fact', 'd-f1', 'evidence_connection', '${DIRECT}'),
      ('authority_binding', 'd-x1', 'evidence_connection', '${DIRECT}'), ('evidence_connection', 'd-e1', 'authority_binding', 'd-x1'),
      ('brief', 'd-b1', 'evidence_connection', 'd-e1');`, 'service_role');
    psql(`insert into public.entity_evidence_retractions(connection_id, reason) values ('${DIRECT}', 'written directly');`, 'service_role');
    expect(queued(DIRECT)).toBe('authority_binding:d-x1,brief:d-b1,evidence_connection:d-e1,fact:d-f1');
    expect(psql(`select public.retract_evidence_connection('${DIRECT}', 'again');`, 'service_role')).toBe('0');
  });

  it('makes a repeat call queue whatever is still missing', () => {
    psql(`${connection(MISSED)} insert into public.entity_dependencies values ('fact', 'm-f1', 'evidence_connection', '${MISSED}'),
      ('fact', 'm-f2', 'evidence_connection', '${MISSED}');`, 'service_role');
    // A marker written with triggers off (as the old schema behaved) and a lost queue row.
    psql(`set session_replication_role = replica;
      insert into public.entity_evidence_retractions(connection_id, reason) values ('${MISSED}', 'lost queue');`);
    expect(queuedCount(MISSED)).toBe('0');
    expect(psql(`select public.retract_evidence_connection('${MISSED}', 'repair');`, 'service_role')).toBe('2');
    psql(`delete from public.entity_reevaluation_queue where dependent_id = 'm-f2';`);
    expect(psql(`select public.retract_evidence_connection('${MISSED}', 'repair');`, 'service_role')).toBe('1');
    expect(queued(MISSED)).toBe('fact:m-f1,fact:m-f2');
    expect(psql(`select distinct reason from public.entity_reevaluation_queue where triggered_by_id = '${MISSED}'`))
      .toBe('needs_reevaluation: lost queue');
  });

  it('queues a dependency recorded after the retraction, directly or through a chain', () => {
    psql(`${connection(LATE)} insert into public.entity_dependencies values ('authority_binding', 'l-x1', 'evidence_connection', '${LATE}');`, 'service_role');
    expect(psql(`select public.retract_evidence_connection('${LATE}', 'late test');`, 'service_role')).toBe('1');
    // Direct: a new dependant of the retracted connection.
    psql(`insert into public.entity_dependencies values ('brief', 'l-b1', 'evidence_connection', '${LATE}');`, 'service_role');
    // Through a chain: a new dependant of something already depending on it.
    psql(`insert into public.entity_dependencies values ('summary', 'l-s1', 'authority_binding', 'l-x1');`, 'service_role');
    // An existing subtree attached later: its whole subtree is queued.
    psql(`insert into public.entity_dependencies values ('evidence_connection', 'l-e2', 'authority_binding', 'l-x2'),
      ('answer_cache', 'l-a1', 'evidence_connection', 'l-e2');`, 'service_role');
    expect(psql(`select count(*) from public.entity_reevaluation_queue where dependent_id in ('l-e2', 'l-a1')`)).toBe('0');
    psql(`insert into public.entity_dependencies values ('authority_binding', 'l-x2', 'evidence_connection', '${LATE}');`, 'service_role');
    expect(queued(LATE)).toBe('answer_cache:l-a1,authority_binding:l-x1,authority_binding:l-x2,brief:l-b1,evidence_connection:l-e2,summary:l-s1');
    expect(psql(`select count(*) from public.entity_reevaluation_queue where triggered_by_id = '${LATE}'
      and reason <> 'needs_reevaluation: late test'`)).toBe('0');
  });

  it('does not queue new links that do not depend on a retracted connection', () => {
    const before = psql('select count(*) from public.entity_reevaluation_queue');
    psql(`${connection(PLAIN)} insert into public.entity_dependencies values ('fact', 'p-f1', 'evidence_connection', '${PLAIN}');`, 'service_role');
    expect(psql('select count(*) from public.entity_reevaluation_queue')).toBe(before);
  });

  it('queues a fan-out larger than the old 10,000 cap in full', () => {
    psql(`${connection(WIDE)} insert into public.entity_dependencies
      select 'fact', 'w-' || g, 'evidence_connection', '${WIDE}' from generate_series(1, 10050) g;`, 'service_role');
    expect(psql(`select count(*) from public.entity_dependents('evidence_connection', '${WIDE}')`)).toBe('10000');
    expect(psql(`select public.retract_evidence_connection('${WIDE}', 'wide');`, 'service_role')).toBe('10050');
    expect(queuedCount(WIDE)).toBe('10050');
  });

  it('queues a chain deeper than six in full and terminates on a cycle', () => {
    psql(`${connection(DEEP)} insert into public.entity_dependencies values ('authority_binding', 'c-1', 'evidence_connection', '${DEEP}');
      -- Alternating binding and connection nodes, twelve deep, then a cycle back to the start.
      insert into public.entity_dependencies select case when g % 2 = 1 then 'authority_binding' else 'evidence_connection' end,
        'c-' || g, case when g % 2 = 1 then 'evidence_connection' else 'authority_binding' end, 'c-' || (g - 1)
        from generate_series(2, 12) g;
      insert into public.entity_dependencies values ('evidence_connection', '${DEEP}', 'evidence_connection', 'c-12');`, 'service_role');
    expect(psql(`select max(depth) from public.entity_dependents('evidence_connection', '${DEEP}')`)).toBe('6');
    expect(psql(`select public.retract_evidence_connection('${DEEP}', 'deep');`, 'service_role')).toBe('12');
    expect(psql(`select count(*) from public.entity_reevaluation_queue where triggered_by_id = '${DEEP}'
      and dependent_id like 'c-%'`)).toBe('12');
    expect(psql(`select count(*) from public.entity_reevaluation_queue where triggered_by_id = '${DEEP}'
      and dependent_id = '${DEEP}'`)).toBe('0');
  });

  it('queues a dependency committed concurrently with the retraction', async () => {
    psql(connection(RACE), 'service_role');
    const writer = psqlAsync(`begin;
      insert into public.entity_dependencies values ('fact', 'r-f1', 'evidence_connection', '${RACE}');
      select pg_sleep(3); commit;`, 'service_role');
    await new Promise((r) => setTimeout(r, 1500));
    const retraction = psqlAsync(`select public.retract_evidence_connection('${RACE}', 'race');`, 'service_role');
    await writer;
    expect(await retraction).toBe('1');
    expect(queued(RACE)).toBe('fact:r-f1');
  });

  it('N2: queues B when one session adds A -> R and another adds B -> A before the first commits', async () => {
    psql(`${connection(CHAIN)}`, 'service_role');
    expect(psql(`select public.retract_evidence_connection('${CHAIN}', 'chain');`, 'service_role')).toBe('0');
    const t1 = settle(psqlAsync(`begin;
      insert into public.entity_dependencies values ('authority_binding', 'n2-a', 'evidence_connection', '${CHAIN}');
      select pg_sleep(3); commit;`, 'service_role'));
    await sleep(1500);
    const t2 = settle(psqlAsync(`insert into public.entity_dependencies values ('evidence_connection', 'n2-b', 'authority_binding', 'n2-a');`, 'service_role'));
    const [one, two] = await Promise.all([t1, t2]);
    expect(one.ok && two.ok, JSON.stringify([one, two])).toBe(true);
    expect(two.at).toBeGreaterThanOrEqual(one.at - 50);
    expect(queued(CHAIN)).toBe('authority_binding:n2-a,evidence_connection:n2-b');
  });

  it('N2 reversed: queues both when B -> A is added first and A -> R second, before either commits', async () => {
    psql(`${connection(CHAIN2)}`, 'service_role');
    expect(psql(`select public.retract_evidence_connection('${CHAIN2}', 'chain2');`, 'service_role')).toBe('0');
    const t1 = settle(psqlAsync(`begin;
      insert into public.entity_dependencies values ('evidence_connection', 'n2r-b', 'authority_binding', 'n2r-a');
      select pg_sleep(3); commit;`, 'service_role'));
    await sleep(1500);
    const t2 = settle(psqlAsync(`insert into public.entity_dependencies values ('authority_binding', 'n2r-a', 'evidence_connection', '${CHAIN2}');`, 'service_role'));
    const [one, two] = await Promise.all([t1, t2]);
    expect(one.ok && two.ok, JSON.stringify([one, two])).toBe(true);
    expect(queued(CHAIN2)).toBe('authority_binding:n2r-a,evidence_connection:n2r-b');
  });

  it('refuses graph writes under REPEATABLE READ, whose snapshot would hide concurrent edges', () => {
    expect(failure(`begin isolation level repeatable read;
      insert into public.entity_dependencies values ('fact', 'rr-f1', 'evidence_connection', '${CHAIN}'); commit;`, 'service_role'))
      .toContain('ENTITY_GRAPH_READ_COMMITTED_REQUIRED');
    expect(psql(`begin isolation level serializable;
      insert into public.entity_dependencies values ('fact', 'sr-f1', 'evidence_connection', '${CHAIN}'); commit;
      select count(*) from public.entity_reevaluation_queue where dependent_id = 'sr-f1';`, 'service_role')).toBe('1');
  });

  it('N5: a direct marker insert and a retraction call never deadlock, in either order', async () => {
    psql(`${connection(MARKED)} insert into public.entity_dependencies values ('fact', 'n5-f1', 'evidence_connection', '${MARKED}');`, 'service_role');
    // The call holds the graph lock (the moment between its lock and its marker insert) when
    // the direct INSERT arrives; the INSERT must wait before its row exists.
    const call = settle(psqlAsync(`begin; select pg_advisory_xact_lock(3707, 4); select pg_sleep(2);
      select public.retract_evidence_connection('${MARKED}', 'by call'); commit;`, 'service_role'));
    await sleep(800);
    const direct = settle(psqlAsync(`insert into public.entity_evidence_retractions values ('${MARKED}', 'direct');`, 'service_role'));
    const [byCall, byInsert] = await Promise.all([call, direct]);
    expect(byCall.ok, JSON.stringify(byCall)).toBe(true);
    expect(byInsert.ok).toBe(false);
    expect(!byInsert.ok && byInsert.error).toContain('duplicate key');
    expect(!byInsert.ok && byInsert.error).not.toContain('deadlock');
    expect(queued(MARKED)).toBe('fact:n5-f1');
    // The other order: an open direct INSERT, then a call, which waits and then reconciles.
    psql(`${connection(hex('0'))} insert into public.entity_dependencies values ('fact', 'n5-f2', 'evidence_connection', '${hex('0')}');`, 'service_role');
    const insertFirst = settle(psqlAsync(`begin; insert into public.entity_evidence_retractions values ('${hex('0')}', 'direct first');
      select pg_sleep(2); commit;`, 'service_role'));
    await sleep(800);
    const callSecond = settle(psqlAsync(`select public.retract_evidence_connection('${hex('0')}', 'call second');`, 'service_role'));
    const [first, second] = await Promise.all([insertFirst, callSecond]);
    expect(first.ok && second.ok, JSON.stringify([first, second])).toBe(true);
    expect(second.ok && second.value).toBe('0');
    expect(psql(`select reason from public.entity_evidence_retractions where connection_id = '${hex('0')}'`)).toBe('direct first');
    expect(queued(hex('0'))).toBe('fact:n5-f2');
  });

  it('holds every graph table lock before the advisory lock', async () => {
    const held = settle(psqlAsync(`begin; select public.entity_graph_lock(); select pg_sleep(4); commit;`, 'service_role'));
    await sleep(1500);
    const locks = psql(`select string_agg(coalesce(c.relname, l.locktype) || '=' || l.mode, ',' order by coalesce(c.relname, l.locktype))
      from pg_locks l left join pg_class c on c.oid = l.relation
      where l.pid <> pg_backend_pid() and l.granted and (c.relname in ('entity_dependencies', 'entity_evidence_retractions',
        'entity_reevaluation_queue') or (l.locktype = 'advisory' and l.classid = 3707 and l.objid = 4))`);
    await held;
    expect(locks).toBe('advisory=ExclusiveLock,entity_dependencies=AccessShareLock,'
      + 'entity_evidence_retractions=RowExclusiveLock,entity_reevaluation_queue=RowExclusiveLock');
  });

  it('N6: applies 20261107110000 while a retraction and a dependency writer are open, without deadlock', async () => {
    psql(`${connection(MIGRATING)}`, 'service_role');
    const retraction = settle(psqlAsync(`begin; select public.retract_evidence_connection('${MIGRATING}', 'during migration');
      select pg_sleep(2); select count(*) from public.entity_dependencies; commit;`, 'service_role'));
    const writer = settle(psqlAsync(`begin;
      insert into public.entity_dependencies values ('fact', 'n6-f1', 'evidence_connection', '${MIGRATING}');
      select pg_sleep(2); commit;`, 'service_role'));
    await sleep(700);
    const migration = settle(psqlAsync(read('20261107110000_entity_matter_guards.sql')));
    const results = await Promise.all([retraction, writer, migration]);
    expect(results.every((r) => r.ok), JSON.stringify(results)).toBe(true);
    expect(results[2].at).toBeGreaterThanOrEqual(Math.max(results[0].at, results[1].at) - 50);
    expect(queued(MIGRATING)).toBe('fact:n6-f1');
    expect(psql(`select count(*) from pg_constraint where conname = 'entity_dependencies_dependent_kind_check'
      and pg_get_constraintdef(oid) like '%matter_anchor%'`)).toBe('1');
  });

  it('gives the rehearsal runner probes that are false before and true after each migration here', () => {
    const probes = execFileSync('/bin/bash', ['-c', `set -euo pipefail; eval "$(sed -n '/^def_has()/,/^)$/p' "$1")";
      for m in "\${MIGRATIONS[@]}"; do printf '%s\t%s\n' "\${m%%|*}" "\${m#*|}"; done`, 'probes', RUNNER], { encoding: 'utf8' })
      .trim().split('\n').map((line) => line.split('\t') as [string, string]);
    const state = Object.fromEntries(probes.filter(([file]) => file >= '20261107100000')
      .map(([file, probe]) => [file, psql(`select (${probe})::text`)]));
    expect(state).toEqual({
      '20261107100000_entity_retraction_guards.sql': 'true',
      '20261107110000_entity_matter_guards.sql': 'true',
      '20261107120000_entity_identity_allocation.sql': 'false',
      '20261107130000_entity_readiness_diagnostics.sql': 'false',
      '20261107140000_entity_held_source_lookup.sql': 'false',
      '20261107150000_entity_identity_cue_scope.sql': 'false',
      '20261107170000_entity_question_reference.sql': 'false',
      '20261120090000_entity_identity_predicate_scope.sql': 'false',
    });
  });

  it('keeps markers append-only and the connection row in place', () => {
    expect(failure(`update public.entity_evidence_retractions set reason = 'x';`)).toContain('ENTITY_EVIDENCE_RETRACTIONS_APPEND_ONLY');
    expect(failure(`delete from public.entity_evidence_retractions;`)).toContain('ENTITY_EVIDENCE_RETRACTIONS_APPEND_ONLY');
    expect(failure(`truncate public.entity_evidence_retractions cascade;`)).toContain('ENTITY_EVIDENCE_RETRACTIONS_APPEND_ONLY');
    expect(failure(`update public.entity_evidence_retractions set reason = 'x';`, 'service_role')).toContain('permission denied');
    expect(psql(`select count(*) from public.entity_evidence_connections where id = '${DIRECT}'`)).toBe('1');
    expect(failure("delete from public.entity_dependencies;")).toContain('ENTITY_DEPENDENCIES_APPEND_ONLY');
  });

  it('keeps the existing refusals and stays closed to anon', () => {
    expect(failure(`select public.retract_evidence_connection('${PLAIN}', ' ');`, 'service_role')).toContain('RETRACTION_REASON_REQUIRED');
    expect(failure(`select public.retract_evidence_connection('${hex('9')}', 'x');`, 'service_role')).toContain('EVIDENCE_CONNECTION_NOT_FOUND');
    expect(failure(`select public.queue_retracted_connection_dependants('${PLAIN}');`, 'service_role')).toContain('EVIDENCE_CONNECTION_NOT_RETRACTED');
    expect(failure(`insert into public.entity_evidence_retractions values ('${hex('9')}', 'x');`, 'service_role')).toContain('foreign key');
    expect(failure(`select public.retract_evidence_connection('${PLAIN}', 'x');`, 'anon')).toContain('permission denied');
    expect(failure(`select * from public.entity_dependents_complete('evidence_connection', '${PLAIN}');`, 'anon')).toContain('permission denied');
    expect(failure(`insert into public.entity_evidence_retractions values ('${PLAIN}', 'x');`, 'anon')).toContain('permission denied');
    expect(psql('select count(*) from public.entity_links_missing_dependencies')).toBe('0');
  });
});

describe('rehearsal runner transaction shape (offline)', () => {
  const shape = (sql: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'tx-shape-'));
    writeFileSync(join(dir, 'm.sql'), sql);
    try {
      execFileSync('/bin/bash', ['-c', `eval "$(sed -n '/^tx_shape()/,/^}/p' "$1")"; tx_shape "$2"`, 'shape', RUNNER, join(dir, 'm.sql')]);
      return 'ok';
    } catch { return 'refused'; } finally { rmSync(dir, { recursive: true, force: true }); }
  };
  it('accepts every listed migration as it stands', () => {
    const files = execFileSync('/bin/bash', ['-c', `eval "$(sed -n '/^def_has()/,/^)$/p' "$1")"; for m in "\${MIGRATIONS[@]}"; do echo "\${m%%|*}"; done`, 'files', RUNNER], { encoding: 'utf8' }).trim().split('\n');
    expect(files.length).toBeGreaterThanOrEqual(11);
    for (const file of files) expect(shape(read(file)), file).toBe('ok');
  });
  it('accepts no transaction control or one outer begin/commit, and refuses anything else', () => {
    expect(shape('-- c\ncreate table t(x int);\n')).toBe('ok');
    expect(shape('-- c\nbegin;\ncreate table t(x int);\ncommit;\n')).toBe('ok');
    expect(shape('begin;\ncreate table t(x int);\ncommit;\ncreate table u(x int);\n')).toBe('refused');
    expect(shape('create table t(x int);\ncommit;\n')).toBe('refused');
    expect(shape('begin;\ncommit;\nbegin;\ncommit;\n')).toBe('refused');
    expect(shape('begin;\nrollback;\n')).toBe('refused');
    expect(shape("alter type t add value if not exists 'x';\nbegin;\ncreate table t(x int);\ncommit;\n")).toBe('ok');
    expect(shape('begin;\ncreate table t(x int);\nend transaction;\ncreate table u(x int);\n')).toBe('refused');
  });
});
