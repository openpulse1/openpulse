import { afterEach, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fixture } from './fixtures/publication-v2/harness';

// Each case starts the real CLI as a child process (up to two, each allowed 15 s by spawnSync).
// Under full-suite load a cold start alone can pass vitest's 5 s default, so the test limit sits
// above the children's own budget: only a CLI that really hangs can fail on time.
vi.setConfig({ testTimeout: 40_000 });

const dirs: string[] = [];
const corpus = () => { const f = fixture(); dirs.push(f.dir); return f; };
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const cli = (args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', resolve('scripts/prepare-source-date-publication.ts'), ...args], {
  encoding: 'utf8', timeout: 15_000, env: { ...process.env, NEXT_PUBLIC_SUPABASE_URL: 'https://network-disabled.invalid' } });

it.each(['validate', 'prepare', 'verify', 'summary'])('runs actual %s command', command => {
  const f = corpus(); const path = join(f.dir, 'package.json'); const before = readFileSync(f.path);
  if (command === 'verify' || command === 'summary') expect(cli(['prepare', f.path, '--output', path]).status).toBe(0);
  let args = [command, f.path];
  if (command === 'prepare') args.push('--output', path);
  if (command === 'verify' || command === 'summary') args = [command, path];
  const out = cli(args); expect(out.status, out.stderr).toBe(0);
  if (command === 'prepare') expect(JSON.parse(out.stdout).known).toBe(0);
  if (command === 'summary') expect(out.stdout).toContain('complete');
  expect(readFileSync(f.path)).toEqual(before);
});
it('resumes a real partial CLI run without dropping split associations', () => {
  const f = corpus(); const checkpoints = join(f.dir, 'checkpoints');
  const one = cli(['prepare', f.path, '--output', join(f.dir, 'partial.json'), '--checkpoint-dir', checkpoints, '--max-docs', '1']);
  expect(one.status, one.stderr).toBe(0); expect(JSON.parse(one.stdout).status).toBe('partial');
  const two = cli(['prepare', f.path, '--output', join(f.dir, 'complete.json'), '--checkpoint-dir', checkpoints]);
  expect(two.status, two.stderr).toBe(0); expect(JSON.parse(two.stdout).resumedGroups).toBe(1); expect(JSON.parse(two.stdout).status).toBe('complete');
});
it('makes summary fail on a corrupt package', () => {
  const f = corpus(); const path = join(f.dir, 'package.json'); expect(cli(['prepare', f.path, '--output', path]).status).toBe(0);
  writeFileSync(path, '{}'); expect(cli(['summary', path]).status).toBe(1); expect(cli(['verify', path]).status).toBe(1);
});
it.each([[], ['prepare'], ['prepare', 'missing.json'], ['prepare', 'missing.json', '--output'],
  ['prepare', 'missing.json', '--output', 'x', '--max-docs', '-1'], ['prepare', 'missing.json', '--output', 'x', '--max-docs', '1oops'],
  ['validate', 'missing.json', '--unknown'], ['verify', 'missing.json', '--output', 'x'],
  ['prepare', 'missing.json', '--output', 'x', '--output', 'y']].map(args => ({ args })))('refuses malformed CLI arguments $args', ({ args }) => {
  expect(cli(args).status).toBe(1);
});
