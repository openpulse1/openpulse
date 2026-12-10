import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// Runs only in a throwaway Postgres container with no network. It never connects to Azure.
// REHEARSAL_CHECKS_DB_TEST=isolated-local npx vitest run __tests__/rehearsal-checks-db.test.ts
// Applies every migration from the first entity migration on (earlier ones need PostGIS) over
// reduced shapes of the older tables, then runs scripts/entities/rehearsal-checks.sql.
const DOCKER = '/usr/bin/docker';
const enabled = process.env.REHEARSAL_CHECKS_DB_TEST === 'isolated-local';
const container = `openpulse-rehearsal-checks-${randomBytes(4).toString('hex')}`;
const root = join(__dirname, '..');
const FIRST_ENTITY_MIGRATION = '20261011235649_entity_discovery_internal_staging.sql';
const fixture = (name: string) => readFileSync(join(__dirname, 'fixtures/rehearsal-checks', name), 'utf8');
const CHECKS = readFileSync(join(root, 'scripts/entities/rehearsal-checks.sql'), 'utf8');
const PREVIOUS = execFileSync('/usr/bin/git', ['-C', root, 'show', '0404ccf:scripts/entities/rehearsal-checks.sql'], { encoding: 'utf8' });

const run = (sql: string) => spawnSync(DOCKER, ['exec', '-i', container, 'psql', '-X', '-qAt', '-U', 'postgres', '-d', 'postgres',
  '-v', 'ON_ERROR_STOP=1'], { input: sql, encoding: 'utf8' });
const psql = (sql: string) => {
  const r = run(sql);
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
};
const LAST_ENTITY_MIGRATION = '20261120090000_entity_identity_predicate_scope.sql';
const M2_PUBLICATION_MIGRATION = '20261210110000_m2_entity_publication.sql';
const AS_REHEARSAL = "set openpulse.check_target = 'rehearsal';\n";
const age = (days: number) => psql(`update public.entity_register_versions set observed_at = observed_at - interval '${days} days'`);
const leftovers = () => psql(`select (select count(*) from public.entities where type = 'matter') || '/'
  || (select count(*) from public.entity_reevaluation_queue) || '/' || (select count(*) from public.entity_evidence_retractions)`);

describe.skipIf(!enabled)('rehearsal checks (isolated local Postgres, all entity migrations)', { timeout: 180_000 }, () => {
  beforeAll(() => {
    execFileSync(DOCKER, ['run', '-d', '--rm', '--network', 'none', '--name', container,
      '--label', 'openpulse.rehearsal-checks-test=true', '--tmpfs', '/var/lib/postgresql/data',
      '-e', 'POSTGRES_PASSWORD=local-only', 'postgres:17-alpine', '-c', 'fsync=off', '-c', 'synchronous_commit=off'],
    { stdio: 'ignore' });
    for (let i = 0; i < 240; i++) {
      try { execFileSync(DOCKER, ['exec', container, 'pg_isready', '-U', 'postgres', '-q'], { stdio: 'ignore' }); psql('select 1'); break; }
      catch { execFileSync('/usr/bin/sleep', ['1']); }
    }
    psql(fixture('base.sql'));
    const migrations = readdirSync(join(root, 'supabase/migrations')).filter((f) => f.endsWith('.sql') && f >= FIRST_ENTITY_MIGRATION
      && f !== '20261107010000_narrative_one_active_shift.sql' // unrelated job, outside this entity fixture
      && f !== '20261119090000_scheduler_source_health.sql' // scheduler health tables, outside this entity fixture
      && f <= LAST_ENTITY_MIGRATION // later files (chunk citations, the M3 worker) are outside these checks
    ).sort();
    expect(migrations.at(-1)).toBe('20261120090000_entity_identity_predicate_scope.sql');
    for (const name of migrations) psql(readFileSync(join(root, 'supabase/migrations', name), 'utf8'));
    psql(fixture('policies.sql'));
    psql(readFileSync(join(root, 'supabase/migrations', M2_PUBLICATION_MIGRATION), 'utf8'));
    psql(`insert into public.knowledge_chunks(id, title, content) values
        ('20000000-0000-4000-8000-000000000001', 'Gazette', 'Proclamation No. 1 of 2025 establishes the commission.');
      insert into public.articles(id, title, content, platform) values ('10000000-0000-4000-8000-000000000001',
        'Commission hears evidence', 'Ms Adele Witness testified before the commission on Tuesday.', 'rss');`);
  }, 600_000);

  afterAll(() => { try { execFileSync(DOCKER, ['rm', '-f', container], { stdio: 'ignore' }); } catch { /* gone */ } }, 60_000);

  it('passes with no person publication, expecting the absent state', () => {
    const r = run(CHECKS);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).toContain('task2 readiness: {"state": "absent"');
    expect(r.stderr).toContain('milestone 2 publication catalogs passed');
    expect(r.stderr).toContain('all rehearsal checks passed');
    expect(leftovers()).toBe('0/0/0');
  });

  it('passes with an accepted publication and a connection whose dependants run nine deep', () => {
    psql(fixture('person-publication.sql'));
    psql(fixture('connection-chain.sql'));
    expect(psql(`select count(*) from public.entity_dependents('evidence_connection', repeat('6', 64))`)).toBe('6');
    expect(psql(`select count(*) from public.entity_dependents_complete('evidence_connection', repeat('6', 64))`)).toBe('12');
    const r = run(CHECKS);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).toMatch(/task2 readiness: \{"state": "ready".*"revision": "1".*"acceptedCount": 1, "diagnosticCount": 0/u);
    expect(r.stderr).toContain('task4 participant dependencies: 3; wrong hash refused');
    expect(r.stderr).toContain('task4 retraction: connection kept, exactly its 12 complete dependants queued, repeat queued 0');
    expect(r.stderr).toContain('all rehearsal checks passed');
    expect(leftovers()).toBe('0/0/0');
  });

  it('tolerates identity proofs that aged past 7 days only on a rehearsal run', () => {
    age(8);
    try {
      const strict = run(CHECKS); // what production-migrate.sh runs
      expect(strict.status).not.toBe(0);
      expect(strict.stderr).toContain('CHECK_FAIL task2 readiness has diagnostics');
      expect(strict.stderr).toContain('PERSON_IDENTITY_PROOF_STALE');
      const rehearsal = run(AS_REHEARSAL + CHECKS); // what rehearsal-migrate.sh runs
      expect(rehearsal.status, rehearsal.stderr).toBe(0);
      expect(rehearsal.stderr).toContain('identity proofs older than 7 days on the rehearsal snapshot; tolerated on rehearsal only');
      expect(rehearsal.stderr).toContain('all rehearsal checks passed');
      expect(leftovers()).toBe('0/0/0');
    } finally { age(-8); }
    expect(run(CHECKS).status).toBe(0);
  });

  it('the 0404ccf checks derived the expected set from the capped walk and fail on the same data', () => {
    expect(run(PREVIOUS).stderr).toContain('CHECK_FAIL retraction queued 12, expected 6');
  });

  it('fails when an invalid receipt leaves readiness unreconciled, which the 0404ccf checks accepted', () => {
    psql(`insert into public.entity_publication_receipts(id, request_sha256, manifest, entities_inserted, bindings_inserted,
      bindings_reused, connections_inserted) values (repeat('8', 64), repeat('9', 64),
      '{"registerId": "za-verified-people", "identities": "not-a-list"}', 0, 0, 0, 0);`);
    const r = run(CHECKS);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('CHECK_FAIL task2 readiness has diagnostics');
    // The rehearsal tolerance covers staleness only: an unreconciled register still fails there.
    const asRehearsal = run(AS_REHEARSAL + CHECKS);
    expect(asRehearsal.status).not.toBe(0);
    expect(asRehearsal.stderr).toContain('CHECK_FAIL task2 readiness has diagnostics');
    const previous = run(PREVIOUS).stderr;
    expect(previous).toContain('task2 readiness: {"state": "unreconciled"');
    expect(previous).not.toContain('CHECK_FAIL task2');
    expect(leftovers()).toBe('0/0/0');
  });
});
