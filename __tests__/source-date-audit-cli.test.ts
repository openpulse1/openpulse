import { afterAll, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { sha256 } from '@/lib/knowledge/source-date-evidence';
import rows from './fixtures/source-date/live-chunks.json';

const dir = mkdtempSync(join(tmpdir(), 'source-date-cli-'));
const script = resolve('scripts/audit-source-dates.ts');
const file = join(dir, 'chunks.json'); writeFileSync(file, JSON.stringify(rows));
const before = sha256(readFileSync(file));
function run(args: string[]) {
  return spawnSync(process.execPath, ['--import', 'tsx', script, ...args], {
    encoding: 'utf8', timeout: 10_000,
    env: { ...process.env, NEXT_PUBLIC_SUPABASE_URL: 'https://network-disabled.invalid', AZURE_DECISION_API_KEY: '' },
  });
}
afterAll(() => { expect(sha256(readFileSync(file))).toBe(before); rmSync(dir, { recursive: true, force: true }); });

it('runs the real JSON CLI on four preserved source rows without altering input', () => {
  const out = run(['--file', file, '--json']); expect(out.status, out.stderr).toBe(0);
  const audit = JSON.parse(out.stdout);
  expect([audit.total, audit.resolved, audit.unresolved, audit.conflicts]).toEqual([4, 3, 1, 0]);
  expect(audit.results[0].resolved_from.source_url).toContain('presidency-receives-part-four');
});
it('runs table output and accepts a single chunk object', () => {
  const one = join(dir, 'single.json'); writeFileSync(one, JSON.stringify(rows[0]));
  const out = run(['--file', one]); expect(out.status).toBe(0);
  expect(out.stdout).toContain('known\t2022-04-29'); expect(out.stdout).toContain('no database writes');
});
it('returns exit 2 for contradictions rather than passing them silently', () => {
  const conflict = join(dir, 'conflict.json'); writeFileSync(conflict, JSON.stringify({ ...rows[0], published_at: '2023-01-01' }));
  const out = run(['--file', conflict, '--json']); expect(out.status).toBe(2);
  expect(JSON.parse(out.stdout).results[0].publication_date).toBeNull();
});
it.each([[], ['--file'], ['--unexpected'], ['--file', file, '--file', file], ['--file', file, 'extra']].map(args => ({ args })))('rejects malformed arguments $args', ({ args }) => {
  const out = run(args); expect(out.status).toBe(1); expect(out.stdout).toBe('');
});
it('refuses malformed JSON and invalid UTF-8', () => {
  const invalid = join(dir, 'invalid.json'); writeFileSync(invalid, '{');
  expect(run(['--file', invalid]).status).toBe(1);
  writeFileSync(invalid, Buffer.from([0xff])); expect(run(['--file', invalid]).status).toBe(1);
});
it('refuses oversized files, wrong field types, and symlinks', () => {
  const invalid = join(dir, 'invalid-size.json'); writeFileSync(invalid, Buffer.alloc(16_000_001));
  expect(run(['--file', invalid]).status).toBe(1);
  writeFileSync(invalid, JSON.stringify({ source_url: rows[0].source_url, content: 42 }));
  expect(run(['--file', invalid]).status).toBe(1);
  const link = join(dir, 'link.json'); symlinkSync(file, link); expect(run(['--file', link]).status).toBe(1);
});
