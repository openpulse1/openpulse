import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// Opt in explicitly. All SQL uses docker exec and a local Unix socket in a new,
// networkless container, with no host mounts, published ports or database URL.
// IEC_STRUCTURED_DB_TEST=isolated-local npx vitest run __tests__/iec-structured-db.test.ts
const enabled = process.env.IEC_STRUCTURED_DB_TEST === 'isolated-local';
const docker = '/usr/bin/docker';
const image = 'postgres:17-alpine';
const container = `openpulse-iec-rls-${randomUUID()}`;
const database = 'iec_rls_fixture';
const migration = readFileSync(join(__dirname, '../supabase/migrations/20261108090000_iec_structured_source_records.sql'), 'utf8');
const versionId = '11111111-1111-4111-8111-111111111111';
const sourceHash = 'b'.repeat(64);
const hash = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const literal = (text: string) => `'${text.replace(/'/g, "''")}'`;
const records = [1, 2].map(sequence => ({
  record_id: `synthetic-row-${sequence}`,
  source_sha256: sourceHash,
  physical_page: 1,
  kind: 'table_row',
  values: { label: `Synthetic observation ${sequence}` },
  evidence: { label: { physical_page: 1, printed_text: `Synthetic observation ${sequence}` } },
}));
const recordTexts = records.map(record => JSON.stringify(record));
const setHash = hash(records.map((record, index) => `${record.record_id}:${hash(recordTexts[index])}`).join('\n'));
const insertVersion = (id: string, preparedHash = 'a'.repeat(64)) => `
  INSERT INTO public.iec_source_versions
    (id, prepared_sha256, source_sha256, dataset_key, dataset_kind, source_url,
     source_pages, expected_records, expected_set_sha256, review_receipt_sha256, descriptor)
  VALUES (${literal(id)}, ${literal(preparedHash)}, ${literal(sourceHash)}, 'synthetic-report',
    'report_observations', 'https://example.test/synthetic.pdf', 1, 2,
    ${literal(setHash)}, ${literal('c'.repeat(64))}, '{}'::jsonb);`;

function query(sql: string) {
  const result = spawnSync(docker, ['exec', '-i', container, 'psql', '-X', '-qAt',
    '-U', 'postgres', '-d', database, '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=verbose'],
  { input: sql, encoding: 'utf8', timeout: 15_000 });
  if (result.error) throw result.error;
  return result;
}

function psql(sql: string): string {
  const result = query(sql);
  if (result.status !== 0) throw new Error(result.stderr || `psql exited ${result.status}`);
  return result.stdout.trim();
}

function permissionDenied(role: string, sql: string, object: string) {
  const result = query(`SET ROLE ${role}; ${sql}`);
  expect(result.status, result.stderr).not.toBe(0);
  expect(result.stderr).toContain('42501:');
  expect(result.stderr).toContain(`permission denied for ${object}`);
}

const tables = ['iec_source_versions', 'iec_source_records'] as const;
const functions = [
  { name: 'stage_iec_source_records', signature: 'uuid,jsonb', args: `${literal(versionId)}, '[]'::jsonb` },
  { name: 'publish_iec_source_version', signature: 'uuid', args: literal(versionId) },
  { name: 'guard_iec_source_record', signature: '', args: '' },
  { name: 'guard_iec_source_version', signature: '', args: '' },
];
const deniedTables = (['anon', 'authenticated'] as const).flatMap(role => tables.flatMap(table => [
  { role, table, operation: 'SELECT', sql: `SELECT * FROM public.${table}` },
  { role, table, operation: 'INSERT', sql: `INSERT INTO public.${table} DEFAULT VALUES` },
]));
const deniedFunctions = (['anon', 'authenticated'] as const).flatMap(role => functions.map(fn => ({ role, ...fn })));

describe.skipIf(!enabled)('structured IEC access (isolated local Postgres)', { timeout: 20_000 }, () => {
  let cleanupRequired = false;

  beforeAll(async () => {
    // Refuse an implicit pull: running the proof needs an already cached image.
    execFileSync(docker, ['image', 'inspect', image], { stdio: 'ignore', timeout: 15_000 });
    cleanupRequired = true;
    execFileSync(docker, ['run', '--pull', 'never', '-d', '--rm', '--network', 'none', '--name', container,
      '--tmpfs', '/var/lib/postgresql/data:rw,nosuid,nodev,size=256m',
      '-e', 'POSTGRES_HOST_AUTH_METHOD=trust', '-e', `POSTGRES_DB=${database}`, image],
    { stdio: 'pipe', timeout: 15_000 });
    let ready = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      // The entrypoint briefly starts a temporary server during initialization.
      // Wait for its final exec of postgres before installing the migration.
      const process = spawnSync(docker, ['exec', container, 'cat', '/proc/1/comm'], { encoding: 'utf8', timeout: 5_000 });
      if (process.error) throw process.error;
      if (process.stdout.trim() === 'postgres' && query('SELECT 1').status === 0) { ready = true; break; }
      await setTimeout(200);
    }
    if (!ready) throw new Error('Isolated PostgreSQL did not become ready');
    psql(`
      CREATE ROLE anon NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
      CREATE ROLE authenticated NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
      CREATE ROLE service_role NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
      CREATE SCHEMA extensions;
      CREATE EXTENSION pgcrypto WITH SCHEMA extensions;
      GRANT USAGE ON SCHEMA public, extensions TO anon, authenticated, service_role;
      -- Reproduce broad inherited defaults, so omissions in REVOKE are visible.
      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;
    `);
    psql(migration);
  }, 60_000);

  afterAll(() => {
    if (!cleanupRequired) return;
    const result = spawnSync(docker, ['rm', '-f', container], { encoding: 'utf8', timeout: 15_000 });
    if (result.error) throw result.error;
    if (result.status !== 0 && !result.stderr.includes('No such container')) throw new Error(result.stderr);
  });

  it('uses PostgreSQL 17, no network, no host mounts or published ports, and tmpfs data', () => {
    const info = JSON.parse(execFileSync(docker, ['inspect', container], { encoding: 'utf8' }))[0];
    expect(info.Config.Image).toBe(image);
    expect(info.HostConfig.NetworkMode).toBe('none');
    expect(info.HostConfig.PortBindings ?? {}).toEqual({});
    expect(info.HostConfig.Binds ?? []).toEqual([]);
    expect(Object.keys(info.HostConfig.Tmpfs)).toContain('/var/lib/postgresql/data');
    expect(info.Mounts.filter((mount: { Type: string }) => mount.Type !== 'tmpfs')).toEqual([]);
    expect(Number(psql('SHOW server_version_num'))).toBeGreaterThanOrEqual(170000);
    expect(Number(psql('SHOW server_version_num'))).toBeLessThan(180000);
  });

  it('uses NOLOGIN NOBYPASSRLS roles without ownership, superuser rights or inherited roles', () => {
    expect(JSON.parse(psql(`SELECT json_agg(json_build_object('name', rolname, 'login', rolcanlogin,
      'superuser', rolsuper, 'bypass', rolbypassrls, 'memberships',
      (SELECT count(*) FROM pg_auth_members WHERE member = r.oid)) ORDER BY rolname)
      FROM pg_roles r WHERE rolname IN ('anon', 'authenticated', 'service_role')`))).toEqual(
      ['anon', 'authenticated', 'service_role'].map(name => ({ name, login: false, superuser: false, bypass: false, memberships: 0 })),
    );
    expect(psql(`SELECT bool_and(relowner <> 'service_role'::regrole AND relrowsecurity)
      FROM pg_class WHERE oid IN ('public.iec_source_versions'::regclass, 'public.iec_source_records'::regclass)`)).toBe('t');
    expect(psql('SET ROLE service_role; SELECT current_user')).toBe('service_role');
  });

  it('has only the five command-specific service_role policies, with no PUBLIC or client policies', () => {
    expect(JSON.parse(psql(`SELECT json_agg(json_build_object('table', tablename, 'command', cmd,
      'roles', roles, 'using', qual, 'check', with_check) ORDER BY tablename, cmd)
      FROM pg_policies WHERE schemaname = 'public' AND tablename IN ('iec_source_versions', 'iec_source_records')`))).toEqual([
      { table: 'iec_source_records', command: 'INSERT', roles: ['service_role'], using: null, check: 'true' },
      { table: 'iec_source_records', command: 'SELECT', roles: ['service_role'], using: 'true', check: null },
      { table: 'iec_source_versions', command: 'INSERT', roles: ['service_role'], using: null, check: 'true' },
      { table: 'iec_source_versions', command: 'SELECT', roles: ['service_role'], using: 'true', check: null },
      { table: 'iec_source_versions', command: 'UPDATE', roles: ['service_role'], using: 'true', check: 'true' },
    ]);
  });

  it('removes broad default grants and grants exactly the permitted table commands', () => {
    for (const table of tables) {
      for (const privilege of ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN']) {
        const allowed = privilege === 'SELECT' || privilege === 'INSERT' || (table === 'iec_source_versions' && privilege === 'UPDATE');
        expect(psql(`SELECT has_table_privilege('service_role', 'public.${table}', '${privilege}')`), `${table}: ${privilege}`).toBe(allowed ? 't' : 'f');
      }
    }
  });

  it('keeps all four functions as invokers and grants execution only to service_role', () => {
    for (const fn of functions) {
      const signature = `public.${fn.name}(${fn.signature})`;
      expect(psql(`SELECT prosecdef FROM pg_proc WHERE oid = ${literal(signature)}::regprocedure`)).toBe('f');
      expect(psql(`SELECT has_function_privilege('service_role', ${literal(signature)}, 'EXECUTE')`)).toBe('t');
      // PUBLIC privilege would also be inherited by these roles.
      for (const role of ['anon', 'authenticated']) {
        expect(psql(`SELECT has_function_privilege('${role}', ${literal(signature)}, 'EXECUTE')`)).toBe('f');
      }
    }
  });

  it('lets service_role stage, publish and read committed rows through RLS with exact text and hashes', () => {
    psql(`SET ROLE service_role; ${insertVersion(versionId)}`);
    expect(psql(`SET ROLE service_role; SELECT public.stage_iec_source_records(${literal(versionId)},
      ${literal(JSON.stringify(recordTexts.slice().reverse()))}::jsonb)`)).toBe('2');
    expect(psql(`SET ROLE service_role; SELECT public.stage_iec_source_records(${literal(versionId)},
      ${literal(JSON.stringify(recordTexts))}::jsonb)`)).toBe('0');
    psql(`SET ROLE service_role; SELECT public.publish_iec_source_version(${literal(versionId)})`);
    // Each call opens a new session: this checks committed persistence, not just a transaction's own writes.
    expect(JSON.parse(psql(`SET ROLE service_role; SELECT json_build_object('status', status,
      'published', published_at IS NOT NULL, 'set_hash', expected_set_sha256)
      FROM public.iec_source_versions WHERE id = ${literal(versionId)}`))).toEqual({ status: 'published', published: true, set_hash: setHash });
    expect(JSON.parse(psql(`SET ROLE service_role; SELECT json_agg(json_build_object('text', record_text,
      'hash', record_sha256, 'body', body) ORDER BY record_id COLLATE "C")
      FROM public.iec_source_records WHERE version_id = ${literal(versionId)}`))).toEqual(
      recordTexts.map((text, index) => ({ text, hash: hash(text), body: records[index] })),
    );
  });

  it('hides rows when the SELECT policies are removed, proving service_role cannot bypass RLS', () => {
    expect(psql(`SET ROLE service_role;
      SELECT (SELECT count(*) FROM public.iec_source_versions) || ':' || (SELECT count(*) FROM public.iec_source_records)`)).toBe('1:2');
    expect(psql(`BEGIN;
      DROP POLICY iec_source_versions_service_role_select ON public.iec_source_versions;
      DROP POLICY iec_source_records_service_role_select ON public.iec_source_records;
      SET LOCAL ROLE service_role;
      SELECT (SELECT count(*) FROM public.iec_source_versions) || ':' || (SELECT count(*) FROM public.iec_source_records);
      ROLLBACK;`)).toBe('0:0');
  });

  it('rejects service_role INSERT when its INSERT policy is absent despite its table grant', () => {
    const result = query(`BEGIN;
      DROP POLICY iec_source_versions_service_role_insert ON public.iec_source_versions;
      SET LOCAL ROLE service_role;
      ${insertVersion('22222222-2222-4222-8222-222222222222', 'd'.repeat(64))}`);
    // Closing the failed session rolls back the policy removal.
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('42501:');
    expect(result.stderr).toContain('new row violates row-level security policy for table "iec_source_versions"');
  });

  it.each([
    { table: 'iec_source_records', command: 'UPDATE', sql: 'UPDATE public.iec_source_records SET body = body' },
    { table: 'iec_source_versions', command: 'DELETE', sql: 'DELETE FROM public.iec_source_versions' },
    { table: 'iec_source_records', command: 'DELETE', sql: 'DELETE FROM public.iec_source_records' },
    { table: 'iec_source_versions', command: 'TRUNCATE', sql: 'TRUNCATE public.iec_source_versions CASCADE' },
    { table: 'iec_source_records', command: 'TRUNCATE', sql: 'TRUNCATE public.iec_source_records' },
  ])('denies service_role $command on $table', ({ table, sql }) => {
    permissionDenied('service_role', sql, `table ${table}`);
  });

  it.each(deniedTables)('denies $role $operation on $table', ({ role, table, sql }) => {
    permissionDenied(role, sql, `table ${table}`);
  });

  it.each(deniedFunctions)('denies $role execution of $name', ({ role, name, args }) => {
    permissionDenied(role, `SELECT public.${name}(${args})`, `function ${name}`);
  });
});
