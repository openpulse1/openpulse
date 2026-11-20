import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// The retraction migration must redefine the two evidence lookups as exact copies of the
// Task 1 definitions plus one filter, so that a retracted connection never reaches PULSE
// and nothing else about evidence delivery changes.
const dir = join(__dirname, '../supabase/migrations');
const task1 = readFileSync(join(dir, '20261017010000_general_person_identity_evidence.sql'), 'utf8');
const migration = readFileSync(join(dir, '20261105110000_entity_retraction_reads.sql'), 'utf8');
const FILTER = '      and not exists(select 1 from public.entity_evidence_retractions retracted where retracted.connection_id=c.id)';
const ANCHOR = '    where c.identity_key=any(p_identity_keys)';

function definition(sql: string, name: string): string {
  const start = sql.search(new RegExp(`create (or replace )?function public\\.${name}\\(`));
  expect(start, name).toBeGreaterThanOrEqual(0);
  const end = sql.indexOf('\n$$;', start);
  expect(end, name).toBeGreaterThan(start);
  return sql.slice(start, end + 4);
}

describe('retracted connections are excluded from evidence reads', () => {
  for (const name of ['lookup_nonperson_entity_evidence', 'lookup_person_entity_evidence']) {
    it(`${name} is the Task 1 definition plus only the retraction filter`, () => {
      const original = definition(task1, name).replace(/^create function/, 'create or replace function');
      const lines = original.split('\n');
      const at = lines.findIndex(line => line.startsWith(ANCHOR));
      expect(at, 'anchor line').toBeGreaterThan(0);
      lines.splice(at + 1, 0, FILTER);
      expect(definition(migration, name)).toBe(lines.join('\n'));
    });
  }

  it('changes nothing else and runs in one transaction', () => {
    const statements = migration.split('\n').filter(line => !line.startsWith('--')).join('\n').trim();
    expect(statements.startsWith('begin;')).toBe(true);
    expect(statements.endsWith('commit;')).toBe(true);
    expect(statements.match(/create or replace function/g)).toHaveLength(2);
    expect(statements).not.toMatch(/\b(drop|grant|revoke|alter|delete|update|insert)\b/i);
  });
});
