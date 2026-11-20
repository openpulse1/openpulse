import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { prepareReconciliation, writeReconciliationPackage } from '@/lib/entities/non-parliament-evidence';
import { copiedInputs, simulatedClock } from './fixtures/non-parliament-v2/harness';

const temporary: string[] = [];
const freshInputs = () => { const data = copiedInputs(); temporary.push(data.dir); simulatedClock(data.dir); return data; };
const run = (args: string[]) => spawnSync(process.execPath, [resolve('node_modules/tsx/dist/cli.mjs'), resolve('scripts/prepare-non-parliament-evidence.ts'), ...args], { encoding: 'utf8', timeout: 12000 });
afterEach(() => { for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe('real non-Parliament preparation CLI', () => {
  it('prepares three supported proposals without writing the census or capture manifest', () => {
    const data = freshInputs(), output = join(data.dir, 'package.json'), before = readFileSync(data.census);
    const result = run(['prepare', data.census, data.manifest, '--output', output]);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).supported).toBe(3);
    expect(readFileSync(data.census)).toEqual(before);
    expect(existsSync(output + '.sha256')).toBe(true);
  });

  it('verifies all sources and census entries from explicit input paths', () => {
    const data = freshInputs(), output = join(data.dir, 'package.json'); writeReconciliationPackage(prepareReconciliation(data.census, data.manifest), output);
    const result = run(['verify', output, data.census, data.manifest]);
    expect(result.status, result.stderr).toBe(0); expect(JSON.parse(result.stdout)).toMatchObject({ valid: true, entities: 176 });
  });

  it('prints an independently verified summary', () => {
    const data = freshInputs(), output = join(data.dir, 'package.json'); writeReconciliationPackage(prepareReconciliation(data.census, data.manifest), output);
    const result = run(['summary', output, data.census, data.manifest]);
    expect(result.status, result.stderr).toBe(0); expect(JSON.parse(result.stdout)).toMatchObject({ supported: 3, unresolved: 173 });
  });

  it.each(['verify', 'summary'])('fails %s when an actual capture is missing', command => {
    const data = freshInputs(), output = join(data.dir, 'package.json'); writeReconciliationPackage(prepareReconciliation(data.census, data.manifest), output);
    rmSync(join(data.dir, 'ipid-government.html'));
    const result = run([command, output, data.census, data.manifest]);
    expect(result.status).toBe(1); expect(JSON.parse(result.stdout).valid).toBe(false);
  });

  it('does not overwrite an existing package', () => {
    const data = freshInputs(), output = join(data.dir, 'package.json'); writeFileSync(output, 'preserved');
    const result = run(['prepare', data.census, data.manifest, '--output', output]);
    expect(result.status).toBe(1); expect(readFileSync(output, 'utf8')).toBe('preserved');
  });

  it.each([
    [], ['prepare'], ['verify'], ['summary'], ['unknown'], ['prepare', 'a', 'b'],
    ['prepare', 'a', 'b', '--unknown'], ['prepare', 'a', 'b', '--output'],
    ['prepare', 'a', 'b', '--output', 'x', '--output', 'y'], ['verify', 'a', 'b', 'c', '--output', 'x'],
  ])('rejects incomplete or unknown invocation %j', (...args) => {
    const result = run(args); expect(result.status).not.toBe(0);
  });
});
