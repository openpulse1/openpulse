import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { loadDocumentChunkRelease } from '../scripts/lib/document-chunk-release';
import { cleanupReleaseFixtures, fixture, tableFixture, withRows } from './chunk-release-fixture';

// Runs only in a throwaway Postgres container with no network. It never connects to Azure.
// CHUNK_PROVENANCE_DB_TEST=isolated-local npx vitest run __tests__/tabular-chunk-provenance-db.test.ts
// The chunks come from the real release loader, so a chunk it prepares must also pass the
// database's own check: the TypeScript and SQL contracts cannot drift apart unnoticed.
const DOCKER = '/usr/bin/docker';
const enabled = process.env.CHUNK_PROVENANCE_DB_TEST === 'isolated-local';
const container = `openpulse-chunk-provenance-${randomBytes(4).toString('hex')}`;
const root = join(__dirname, '..');
const read = (name: string) => readFileSync(join(root, 'supabase/migrations', name), 'utf8');
const MIGRATION = '20261209150000_tabular_chunk_provenance.sql';
const SIGNATURE = 'public.valid_chunk_provenance(jsonb,integer,integer)';

const run = (sql: string) => spawnSync(DOCKER, ['exec', '-i', container, 'psql', '-X', '-qAt',
  '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1'], { input: sql, encoding: 'utf8' });
const psql = (sql: string) => {
  const r = run(sql);
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
};
const failure = (sql: string) => { const r = run(sql); return r.status === 0 ? 'NO_ERROR' : r.stderr; };
const literal = (value: unknown) => `'${JSON.stringify(value).replaceAll("'", "''")}'::jsonb`;

/** The function as 20261007150128 created it, before tabular rows existed. */
const originalFunction = () => {
  const text = read('20261007150128_preserve_canonical_chunk_provenance.sql');
  const start = text.indexOf('create function public.valid_chunk_provenance');
  return text.slice(start, text.indexOf('$$;', start) + 3);
};

type Provenance = Record<string, unknown> & { page_start: number; page_end: number };
const prepared = (f: ReturnType<typeof fixture>): Provenance[] => {
  const release = loadDocumentChunkRelease(f.file, f.sha);
  return release.prepare(release.units[0]).provenance as unknown as Provenance[];
};
const insert = (table: string, p: Provenance) =>
  `insert into public.${table} (page_start, page_end, source_provenance) values (${p.page_start}, ${p.page_end}, ${literal(p)});`;
const CONSTRAINT = /violates check constraint "(knowledge_source|staging_source)_provenance_valid"/;

describe.skipIf(!enabled)('tabular chunk provenance (isolated local Postgres)', { timeout: 180_000 }, () => {
  beforeAll(() => {
    execFileSync(DOCKER, ['run', '-d', '--rm', '--network', 'none', '--name', container,
      '--label', 'openpulse.chunk-provenance-test=true', '--tmpfs', '/var/lib/postgresql/data',
      '-e', 'POSTGRES_PASSWORD=local-only', 'postgres:17-alpine', '-c', 'fsync=off', '-c', 'synchronous_commit=off'],
    { stdio: 'ignore' });
    for (let i = 0; i < 240; i++) {
      try { execFileSync(DOCKER, ['exec', container, 'pg_isready', '-U', 'postgres', '-q'], { stdio: 'ignore' }); psql('select 1'); break; }
      catch { execFileSync('/usr/bin/sleep', ['1']); }
    }
    psql(`
      create role anon nologin; create role authenticated nologin; create role service_role nologin;
      ${originalFunction()}
      revoke all on function ${SIGNATURE} from public, anon, authenticated;
      grant execute on function ${SIGNATURE} to service_role;
      -- Reduced to the columns the constraint reads; the constraints are the production ones.
      create table public.knowledge_chunks (id bigint generated always as identity primary key,
        page_start integer, page_end integer, source_provenance jsonb,
        constraint knowledge_source_provenance_valid check (public.valid_chunk_provenance(source_provenance,page_start,page_end)));
      create table public.knowledge_chunk_staging (id bigint generated always as identity primary key,
        page_start integer, page_end integer, source_provenance jsonb,
        constraint staging_source_provenance_valid check (public.valid_chunk_provenance(source_provenance,page_start,page_end)));
    `);
  }, 180_000);
  afterAll(() => { spawnSync(DOCKER, ['rm', '-f', container], { stdio: 'ignore' }); });
  afterEach(() => cleanupReleaseFixtures());

  it('refuses a spreadsheet chunk before the migration and keeps PDF chunks valid', () => {
    const pdf = prepared(fixture())[0];
    psql(insert('knowledge_chunks', pdf));
    psql("insert into public.knowledge_chunks (page_start, page_end, source_provenance) values (null, null, null);");
    const table = prepared(withRows(tableFixture(), 9502))[0];
    expect(failure(insert('knowledge_chunks', table))).toMatch(CONSTRAINT);
  });

  it('applies as one transaction and leaves the function granted only to service_role', () => {
    psql(read(MIGRATION));
    // The probe both migration runners use to decide the file is complete.
    expect(psql(`select coalesce(position('source_table_row_1_based' in pg_get_functiondef(to_regprocedure('${SIGNATURE}'))),0)>0
      and has_function_privilege('service_role', to_regprocedure('${SIGNATURE}'), 'execute')`)).toBe('t');
    expect(psql(`select has_function_privilege('anon', to_regprocedure('${SIGNATURE}'), 'execute')
      or has_function_privilege('authenticated', to_regprocedure('${SIGNATURE}'), 'execute')`)).toBe('f');
    psql(read(MIGRATION)); // re-running is harmless
  });

  it('keeps every existing row valid under the new definition', () => {
    expect(psql('select count(*) from public.knowledge_chunks where not public.valid_chunk_provenance(source_provenance,page_start,page_end)')).toBe('0');
  });

  it('accepts the loader\'s spreadsheet chunk in staging and in published chunks', () => {
    const table = prepared(withRows(tableFixture(), 9502))[0];
    expect(table.page_reference_basis).toBe('source_table_row_1_based');
    psql(insert('knowledge_chunk_staging', table));
    psql(insert('knowledge_chunks', table));
    psql(insert('knowledge_chunks', prepared(fixture())[0]));
  });

  it.each([
    ['a spreadsheet chunk without its sheet', (p: Provenance) => { delete p.source_table; }],
    ['a PDF chunk that names a sheet', (p: Provenance) => { p.page_reference_basis = 'original_pdf_physical_page_1_based'; }],
    ['a blank sheet name', (p: Provenance) => { p.source_table = '   '; }],
    ['a sheet name that is not text', (p: Provenance) => { p.source_table = 7; }],
    ['an unknown basis', (p: Provenance) => { p.page_reference_basis = 'printed_folio'; }],
    ['rows past the end of the sheet', (p: Provenance) => { p.original_pages = 3; }],
  ])('refuses %s in both tables', (_, mutate) => {
    const p = structuredClone(prepared(withRows(tableFixture(), 9502))[0]);
    mutate(p);
    expect(failure(insert('knowledge_chunks', p))).toMatch(CONSTRAINT);
    expect(failure(insert('knowledge_chunk_staging', p))).toMatch(CONSTRAINT);
  });

  it('refuses row columns that disagree with the provenance', () => {
    const p = prepared(withRows(tableFixture(), 9502))[0];
    expect(failure(`insert into public.knowledge_chunks (page_start, page_end, source_provenance)
      values (${p.page_start}, ${p.page_end + 1}, ${literal(p)});`)).toMatch(CONSTRAINT);
  });
});
