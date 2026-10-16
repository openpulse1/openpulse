import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const root = resolve(__dirname, '..');
const directories: string[] = [];
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'appointment-cli-')); directories.push(dir);
  const selection = join(dir, 'selection.json'); const out = join(dir, 'publication.json');
  writeFileSync(selection, JSON.stringify([
    { biography: 'government-biography', profile: 'parliament-profile', members: 'parliament-members', ministers: 'parliament-ministers' },
    ...['schreiber', 'godongwana'].map(slug => ({ biography: 'government-' + slug, profile: 'profile-' + slug,
      members: 'parliament-members', ministers: 'parliament-ministers', parties: 'parliament-parties' })),
  ]));
  const clock = join(dir, 'clock.mjs'); writeFileSync(clock, "Date.now=()=>Date.parse('2026-10-14T01:00:00Z');\n");
  const run = (...args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', '--import', clock,
    'scripts/prepare-appointment-publication.ts', ...args], { cwd: root, encoding: 'utf8', timeout: 30_000,
    env: { PATH: process.env.PATH, NODE_ENV: 'test' } });
  const prepare = () => run('prepare', '--captures', '__tests__/fixtures/entity-appointment-proof', '--selection', selection, '--out', out);
  return { dir, selection, out, prepare, run };
}
afterEach(() => { for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe('real appointment publication command', () => {
  it('prepares and verifies three real-source claims without credentials', () => {
    const h = fixture(); const result = h.prepare();
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ status: 'prepared', claims: 3, databaseWrites: 0 });
    const verified = h.run('--package', h.out);
    expect(verified.status, verified.stderr).toBe(0);
    expect(JSON.parse(verified.stdout).claims.map((claim: { name: string }) => claim.name).sort()).toEqual(['Enoch Godongwana', 'Leon Amos Schreiber', 'Siviwe Gwarube']);
    expect(h.prepare().status).not.toBe(0);
  }, 30_000);
  it('rejects changed retained evidence on actual command execution', () => {
    const h = fixture(); expect(h.prepare().status).toBe(0);
    const saved = JSON.parse(readFileSync(h.out, 'utf8')); saved.claims[0].sources.biography.raw += 'altered';
    writeFileSync(h.out, JSON.stringify(saved));
    const result = h.run('verify', '--package', h.out);
    expect(result.status).toBe(1); expect(result.stderr.trim()).toBe('APPOINTMENT_SOURCE_HASH_MISMATCH');
  }, 30_000);
  it('does not support execution and requires explicit database configuration for preflight', () => {
    const h = fixture(); expect(h.prepare().status).toBe(0);
    expect(h.run('execute', '--package', h.out).status).toBe(1);
    const result = h.run('preflight', '--package', h.out);
    expect(result.status).toBe(1); expect(result.stderr.trim()).toBe('APPOINTMENT_PREFLIGHT_CONFIGURATION_REQUIRED');
  }, 30_000);
});
