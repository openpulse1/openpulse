import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { normalizeMatterReference, questionAnchorProblem } from '@/lib/entities/matters';

// Runs only in a throwaway Postgres container with no network. It never connects to Azure.
// ENTITY_QUESTION_REFERENCE_DB_TEST=isolated-local npx vitest run __tests__/entity-question-reference-db.test.ts
const DOCKER = '/usr/bin/docker';
const enabled = process.env.ENTITY_QUESTION_REFERENCE_DB_TEST === 'isolated-local';
const container = `openpulse-question-ref-${randomBytes(4).toString('hex')}`;
const migration = readFileSync(join(__dirname, '../supabase/migrations/20261107170000_entity_question_reference.sql'), 'utf8');

const psql = (sql: string) => execFileSync(DOCKER, ['exec', '-i', container, 'psql', '-X', '-qAt',
  '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1'],
{ input: sql, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
const failure = (sql: string): string => {
  try { psql(sql); } catch (error) { return String((error as { stderr?: string }).stderr ?? error); }
  return 'NO_ERROR';
};
const lit = (value: string) => `'${value.replace(/'/g, "''")}'`;

// Every spelling the importers might use, plus references that must keep their old key.
const references = [
  'Question 101/2026', 'Question 101 of 2026', 'Q101/2026', 'Question No. 101 (2026)', 'question no 101-2026',
  'QUESTION 101, 2026', 'Question 012/2026', 'Question 1011/2026', 'Question 101/2025', 'Question 101',
  'QUESTION-101-2026', 'RFQ 12/2025', 'RFQ 13/2025', 'Proclamation R. 24 of 2020', 'Proclamation No. 269 of 2025',
  'CAS 9/2025', ' / - ', 'Q 7/1999', 'Question 101/3026', 'questions 5/2026', 'Quest 101/2026',
];
const recordTypes = ['oral question', 'written question', 'oral question 2026', 'questions', 'tender', 'proclamation 2025'];

describe.skipIf(!enabled)('question reference keys (isolated local Postgres)', { timeout: 120_000 }, () => {
  beforeAll(() => {
    execFileSync(DOCKER, ['run', '-d', '--rm', '--network', 'none', '--name', container, '--tmpfs', '/var/lib/postgresql/data',
      '-e', 'POSTGRES_PASSWORD=local-only', 'postgres:17-alpine', '-c', 'fsync=off'], { stdio: 'ignore' });
    for (let i = 0; i < 240; i++) {
      try { execFileSync(DOCKER, ['exec', container, 'pg_isready', '-U', 'postgres', '-q'], { stdio: 'ignore' }); psql('select 1'); break; }
      catch { execFileSync('/usr/bin/sleep', ['1']); }
    }
    // Only the objects the migration touches: the roles it grants to and a minimal anchors table.
    psql(`create role anon nologin; create role authenticated nologin; create role service_role nologin;
      create table public.entity_matter_anchors (record_type text not null, reference text not null);`);
    psql(migration);
  }, 180_000);
  afterAll(() => { execFileSync(DOCKER, ['rm', '-f', container], { stdio: 'ignore' }); });

  it('normalises every reference exactly as normalizeMatterReference does', () => {
    for (const reference of references) {
      expect(psql(`select public.normalize_matter_reference(${lit(reference)})`), reference).toBe(normalizeMatterReference(reference));
    }
  });

  it('agrees with questionAnchorProblem for every record type and reference', () => {
    for (const recordType of recordTypes) for (const reference of references) {
      const sql = psql(`select coalesce(public.matter_question_anchor_problem(${lit(recordType)}, ${lit(reference)}), 'null')`);
      expect(sql, `${recordType} | ${reference}`).toBe(questionAnchorProblem(recordType, reference) ?? 'null');
    }
  });

  it('refuses question anchors that break the rule and accepts the decided form', () => {
    expect(failure(`insert into public.entity_matter_anchors values ('oral question 2026', 'Question 101')`)).toContain('MATTER_RECORD_TYPE_HAS_YEAR');
    expect(failure(`insert into public.entity_matter_anchors values ('oral question', 'Question 101')`)).toContain('MATTER_QUESTION_YEAR_REQUIRED');
    expect(failure(`insert into public.entity_matter_anchors values ('oral question', 'Question 101/2026')`)).toBe('NO_ERROR');
    expect(failure(`insert into public.entity_matter_anchors values ('tender', 'RFQ 12/2025')`)).toBe('NO_ERROR');
    expect(psql('select count(*) from public.entity_matter_anchors')).toBe('2');
  });

  it('grants the new functions to service_role only', () => {
    expect(psql(`select has_function_privilege('anon', 'public.matter_question_anchor_problem(text,text)', 'execute')`)).toBe('f');
    expect(psql(`select has_function_privilege('service_role', 'public.matter_question_anchor_problem(text,text)', 'execute')`)).toBe('t');
  });
});
