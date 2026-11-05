import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { runTask1HeadAmbiguityPg, runTask1MissingBindingPg, runTask1ReadinessPg,
  runTask1RuntimeResultPg } from './fixtures/person-identities/task1-readiness-pg';

const authorized = process.env.PERSON_TASK1_BOUNDARY_DB_AUTHORIZATION === 'fresh-bounded-correction';
const approvedMigrationSha256 = process.env.PERSON_TASK1_APPROVED_MIGRATION_SHA256 ?? '';

describe.skipIf(!authorized)('Task 1 bounded correction on real disposable PostgreSQL', () => {
  beforeAll(() => {
    if (!/^[a-f0-9]{64}$/u.test(approvedMigrationSha256)
      || approvedMigrationSha256 === '210c2a77c5b48c80ec4da049903a010d8de175ad83a5e3711c10659ead4ee051') {
      throw new Error('NEW_REVIEWED_MIGRATION_HASH_REQUIRED');
    }
    vi.stubEnv('ENTITY_APPOINTMENTS_ENABLED', 'false');
  });
  afterAll(() => vi.unstubAllEnvs());

  it('preserves the actual HEAD ambiguity result and withholds an alias-colliding party', async () => {
    const result = await runTask1HeadAmbiguityPg({ authorization: 'fresh-structural-scenarios', approvedMigrationSha256,
      outputName: 'head-ambiguity.json', databaseName: 'task1_bounded_head_control_20261019', applyReviewedSchema: true });
    expect(result.status).toBe('PASSED');
    expect(result.checks.every(check => check.result === 'PASS')).toBe(true);
  }, 180000);

  it('contains real SQLSTATE faults and reports unavailable person sections through actual application readers', async () => {
    const result = await runTask1ReadinessPg({ authorization: 'fresh-structural-scenarios', approvedMigrationSha256,
      outputName: 'bounded-pg-results.json', applyReviewedSchema: true });
    expect(result.status).toBe('PASSED');
    expect(result.checks.every(check => check.result === 'PASS')).toBe(true);
    expect(result.measurements.some(measurement => measurement.reader === 'application direct evidence'
      && measurement.returnedRows === 3)).toBe(true);
  }, 900000);

  it('reports a deleted accepted person binding without changing nonperson or unbound reader results', async () => {
    const result = await runTask1MissingBindingPg({ authorization: 'fresh-structural-scenarios', approvedMigrationSha256,
      outputName: 'missing-binding-final-source.json', databaseName: 'task1_bounded_fresh_20261019' });
    expect(result.status).toBe('PASSED');
    expect(result.checks.every(check => check.result === 'PASS')).toBe(true);
  }, 180000);

  it('preserves runtime result diagnostics and partial nonperson rows on real PostgreSQL', async () => {
    const result = await runTask1RuntimeResultPg({ authorization: 'fresh-structural-scenarios', approvedMigrationSha256,
      outputName: 'runtime-final-source.json', databaseName: 'task1_bounded_fresh_20261019' });
    expect(result.status).toBe('PASSED');
    expect(result.checks.every(check => check.result === 'PASS')).toBe(true);
  }, 180000);
});
