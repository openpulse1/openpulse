import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PERSON_FAILURE_CODES, PERSON_HASHED_FAILURE_CODES, personFailureCode } from '@/lib/entities/person-readiness';

// The migration test runs only in a throwaway Postgres container with no network. It never connects to Azure.
// ENTITY_READINESS_DIAGNOSTICS_DB_TEST=isolated-local npx vitest run __tests__/entity-readiness-diagnostics-db.test.ts
const DOCKER = '/usr/bin/docker';
const enabled = process.env.ENTITY_READINESS_DIAGNOSTICS_DB_TEST === 'isolated-local';
const container = `openpulse-readiness-diag-${randomBytes(4).toString('hex')}`;
const read = (name: string) => readFileSync(join(__dirname, '../supabase/migrations', name), 'utf8');
const MIGRATION = '20261107130000_entity_readiness_diagnostics.sql';
const ORIGINAL = '20261017010000_general_person_identity_evidence.sql';
const PRIVATE_TEXT = 'Jane Citizen 0821234567';
const FUNCTIONS = ['person_publication_readiness_status', 'find_person_entity_register_names_result',
  'search_person_entity_directory_result', 'lookup_person_entity_evidence_result', 'load_entity_query_context_v2'];

function definition(sql: string, name: string): string {
  const start = sql.search(new RegExp(`^create (or replace )?function public\\.${name}\\(`, 'mu'));
  if (start < 0) throw new Error(`MISSING_${name}`);
  const end = sql.indexOf('\n$$;', start);
  return sql.slice(start, end + 4);
}

describe('readiness diagnostics migration text', () => {
  it('redefines each function as the original definition with only the failure-code change', () => {
    const migration = read(MIGRATION), original = read(ORIGINAL);
    for (const name of FUNCTIONS) {
      const restored = definition(migration, name)
        .replace(/^create or replace function/u, 'create function')
        .replace(' failure_id text;', '')
        .replace(/\n *failure_message:=public\.person_read_failure_code\(failure_message\); failure_id:=gen_random_uuid\(\)::text;/u, '')
        .replaceAll(",'correlationId',failure_id", '');
      const source = definition(original, name).replace(/^create or replace function/u, 'create function');
      expect(restored, name).toBe(source);
      expect(definition(migration, name)).not.toMatch(/'message',failure_message(?!,'correlationId')/u);
    }
  });
});

// Files whose raised codes can reach a person-read diagnostic, directly or through a reader they call.
const READER_FILES = ['repository', 'connection-repository', 'query-read-snapshot', 'published-corpus-connections', 'runtime',
  'person-readiness', 'evidence', 'connections', 'person-identity', 'request-connection-repository']
  .map(name => join(__dirname, '../lib/entities', `${name}.ts`));

/** Latest definition of every function reachable from the five failure handlers. */
function readPathFunctions(): Map<string, string> {
  const definitions = new Map<string, string>();
  for (const file of readdirSync(join(__dirname, '../supabase/migrations')).filter(name => name.endsWith('.sql')).sort()) {
    // Index lookups, not one backtracking regex: the body is the text between the first $$ after the
    // signature and the next $$; (the same span the earlier pattern captured).
    const sql = read(file);
    for (const match of sql.matchAll(/create (?:or replace )?function public\.(\w+)\(/gu)) {
      const open = sql.indexOf('$$', match.index), close = open < 0 ? -1 : sql.indexOf('$$;', open + 2);
      if (close > open) definitions.set(match[1], sql.slice(open + 2, close));
    }
  }
  const reached = new Map<string, string>(), stack = [...FUNCTIONS];
  while (stack.length) {
    const name = stack.pop()!;
    if (reached.has(name) || !definitions.has(name)) continue;
    reached.set(name, definitions.get(name)!);
    for (const call of definitions.get(name)!.matchAll(/public\.(\w+)\(/gu)) stack.push(call[1]);
  }
  return reached;
}

describe('finite person failure codes', () => {
  const helper = definition(read(MIGRATION), 'person_read_failure_code');
  it('applies the migration as one transaction', () => {
    const statements = read(MIGRATION).split('\n').filter(line => line.trim() && !line.startsWith('--'));
    expect(statements[0]).toBe('begin;');
    expect(statements.at(-1)).toBe('commit;');
  });
  it('lists exactly the application codes and hashed codes in the database helper', () => {
    const list = /array\[([\s\S]*?)\]::text\[\]/u.exec(helper)![1];
    expect([...list.matchAll(/'([A-Z0-9_]+)'/gu)].map(match => match[1])).toEqual([...PERSON_FAILURE_CODES]);
    const groups = [...helper.matchAll(/'\^\(([A-Z_|]+)\)\((?:: (identity|receipt) )\|:\)\[a-f0-9\]\{64\}\$'/gu)];
    expect(Object.fromEntries(groups.map(match => [match[2], match[1].split('|')]))).toEqual(PERSON_HASHED_FAILURE_CODES);
  });
  it('covers every code the person read paths raise', () => {
    const raised = new Set<string>();
    for (const file of READER_FILES) {
      for (const match of readFileSync(file, 'utf8').matchAll(/Error\('([A-Z][A-Z0-9_]+)'|message: '([A-Z][A-Z0-9_]+)'/gu)) raised.add(match[1] ?? match[2]);
    }
    for (const body of readPathFunctions().values()) {
      for (const match of body.matchAll(/raise exception '([A-Z][A-Z0-9_]+)'/gu)) raised.add(match[1]);
    }
    expect(raised.size).toBeGreaterThan(40);
    expect([...raised].filter(code => !PERSON_FAILURE_CODES.includes(code))).toEqual([]);
  });
  it('rejects code-shaped text that is not a known code', () => {
    expect(personFailureCode('JANE_CITIZEN_0821234567')).toBe('PERSON_READ_FAILED');
  });
});

describe.skipIf(!enabled)('readiness diagnostics (isolated local Postgres)', { timeout: 120_000 }, () => {
  const psql = (sql: string) => {
    const run = spawnSync(DOCKER, ['exec', '-i', container, 'psql', '-X', '-qAt', '-U', 'postgres', '-d', 'postgres',
      '-v', 'ON_ERROR_STOP=1'], { input: sql, encoding: 'utf8' });
    if (run.status !== 0) throw new Error(run.stderr);
    return { stdout: run.stdout.trim(), stderr: run.stderr };
  };
  beforeAll(() => {
    execFileSync(DOCKER, ['run', '-d', '--rm', '--network', 'none', '--name', container,
      '--label', 'openpulse.readiness-diagnostics-test=true', '--tmpfs', '/var/lib/postgresql/data',
      '-e', 'POSTGRES_PASSWORD=local-only', 'postgres:17-alpine', '-c', 'fsync=off', '-c', 'synchronous_commit=off'],
    { stdio: 'ignore' });
    for (let i = 0; i < 240; i++) {
      try { execFileSync(DOCKER, ['exec', container, 'pg_isready', '-U', 'postgres', '-q'], { stdio: 'ignore' }); psql('select 1'); break; }
      catch { execFileSync('/usr/bin/sleep', ['1']); }
    }
    // Only the functions the failure paths reach are stubbed; each raises text resembling personal data.
    psql(`
      create role anon nologin; create role authenticated nologin; create role service_role nologin;
      create function public.has_person_read_candidates(text[],text[],text,text[]) returns boolean language plpgsql as $$
        begin raise exception using errcode='42501', message='${PRIVATE_TEXT}'; end $$;
      create function public.person_publication_readiness(p_after text default null,p_limit integer default 100) returns jsonb
        language plpgsql as $$ begin raise exception using errcode='XX000', message='${PRIVATE_TEXT}'; end $$;
      create function public.load_nonperson_entity_query_context_v2(text[],text[],text[],text[]) returns jsonb
        language sql as $$ select '{"references":[]}'::jsonb $$;
    `);
    psql(read(MIGRATION));
  }, 300_000);
  afterAll(() => { try { execFileSync(DOCKER, ['rm', '-f', container], { stdio: 'ignore' }); } catch { /* gone */ } }, 60_000);

  const calls: Array<[string, string]> = [
    ['person_publication_readiness_status', 'select public.person_publication_readiness_status()'],
    ['find_person_entity_register_names_result', "select public.find_person_entity_register_names_result(array['jane citizen'])"],
    ['search_person_entity_directory_result', "select public.search_person_entity_directory_result(array['jane'])"],
    ['lookup_person_entity_evidence_result', `select public.lookup_person_entity_evidence_result(array['${'a'.repeat(64)}'])`],
    ['load_entity_query_context_v2', "select public.load_entity_query_context_v2(array['jane citizen'],array[]::text[],array[]::text[],array[]::text[])"],
  ];
  it.each(calls)('%s returns and logs only a code, SQLSTATE and correlation id', (name, call) => {
    const { stdout, stderr } = psql(`set client_min_messages=log; ${call};`);
    const value = JSON.parse(stdout);
    const operator = name === 'person_publication_readiness_status' ? value.operatorDiagnostic
      : name === 'load_entity_query_context_v2' ? value.personReadiness.operatorDiagnostic : value.readiness.operatorDiagnostic;
    expect(operator).toEqual({ sqlstate: expect.stringMatching(/^(42501|XX000)$/u), message: 'PERSON_READ_FAILED',
      correlationId: expect.stringMatching(/^[0-9a-f-]{36}$/u) });
    if (value.diagnostic !== undefined) expect(value.diagnostic).toMatchObject({ message: 'PERSON_READ_FAILED', correlationId: operator.correlationId });
    expect(stderr).toContain(operator.correlationId);
    for (const text of [stdout, stderr]) { expect(text).not.toContain('Jane'); expect(text).not.toContain('0821234567'); }
  });

  it('agrees with the application allowlist', () => {
    const hash = 'd'.repeat(64);
    const inputs = ['PERSON_QUERY_CONTEXT_LIMIT', `PERSON_LEGACY_RECONCILIATION_REQUIRED: identity ${hash}`,
      `PERSON_RECEIPT_MANIFEST_INVALID: receipt ${hash}`, `PERSON_IDENTITY_PUBLICATION_MISMATCH:${hash}`,
      `PERSON_READ_INCOMPLETE: ${PRIVATE_TEXT}`, PRIVATE_TEXT, 'permission denied for table entities', 'ECONNRESET', '',
      `PERSON_X ${PRIVATE_TEXT}`, 'A'.repeat(300), 'JANE_CITIZEN_0821234567', `JANE_CITIZEN: identity ${hash}`,
      `PERSON_QUERY_CONTEXT_LIMIT:${hash}`, `PERSON_RECEIPT_MANIFEST_INVALID: identity ${hash}`, 'PERSON_READ_INCOMPLETE',
      `PERSON_PUBLICATION_HEAD_MISSING: receipt ${hash}`, `PERSON_IDENTITY_PROOF_STALE:${hash}`];
    const literals = inputs.map(value => `'${value.replace(/'/gu, "''")}'`).join(',');
    const { stdout } = psql(`select jsonb_agg(public.person_read_failure_code(value) order by ordinality)
      from unnest(array[${literals}]::text[]) with ordinality value;`);
    expect(JSON.parse(stdout)).toEqual(inputs.map(personFailureCode));
    expect(psql('select public.person_read_failure_code(null)').stdout).toBe('PERSON_READ_FAILED');
  });

  it('grants the helper to service_role only', () => {
    expect(psql(`select string_agg(r, ',' order by r) from unnest(array['anon','authenticated','service_role']) r
      where has_function_privilege(r, 'public.person_read_failure_code(text)', 'execute')`).stdout).toBe('service_role');
  });
});
