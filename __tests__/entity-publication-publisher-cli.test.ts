import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { publicationFixture } from './fixtures/entity-publication-publisher/cases';

const ROOT = resolve(__dirname, '..');
const temporary: string[] = [];
afterEach(() => { for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true }); });
function run(script: string, args: string[]) {
  return spawnSync(process.execPath, ['--import', 'tsx', join(ROOT, 'scripts', script), ...args],
    { cwd: ROOT, encoding: 'utf8', timeout: 30000 });
}
function prepared() {
  const f = publicationFixture(); const directory = mkdtempSync(join(tmpdir(), 'publication-executor-cli-')); temporary.push(directory);
  const captures = join(directory, 'captures'); mkdirSync(captures);
  const { raw, ...metadata } = f.input.registerCaptures[0];
  writeFileSync(join(captures, 'members.html'), raw); writeFileSync(join(captures, 'members.meta.json'), JSON.stringify(metadata));
  const entities = join(directory, 'entities.json'); writeFileSync(entities, '[]'); const out = join(directory, 'out');
  const result = run('prepare-entity-publication.ts', ['prepare', '--captures', captures, '--entities', entities, '--out', out]);
  expect(result.status, result.stderr).toBe(0);
  return { out, entities };
}
describe('real publication CLI', { timeout: 30000 }, () => {
  it('defaults to verification with no database target or caller-supplied implementation hash', () => {
    const f = prepared(); const result = run('publish-entity-publication.ts', ['--dir', f.out]);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ status: 'verified', productionWrites: 0,
      publicationHash: readFileSync(join(f.out, 'publication.hash'), 'utf8').trim(), outputs: { bindingCount: 2 } });
  });
  it('re-reads frozen files and rejects canonical changes', () => {
    const f = prepared(); writeFileSync(f.entities, '[{"id":"11111111-1111-4111-8111-111111111111","name":"Changed","type":"person"}]');
    const result = run('publish-entity-publication.ts', ['verify', '--dir', f.out]);
    expect(result.status).toBe(1); expect(result.stderr).toContain('PUBLICATION_INPUT_CHANGED');
  });
  it.each([
    ['execute', '--dir', '/unused'],
    ['execute', '--dir', '/unused', '--db-url', 'https://database.test'],
    ['verify', '--dir', '/unused', '--implementation', 'a'.repeat(64)],
    ['verify', '--dir', '/unused', '--dir', '/other'],
    ['verify', '--dir'],
    ['recover', '--hash', 'a'.repeat(64), '--container', 'production', '--database', 'postgres'],
  ])('rejects incomplete, unsupported or nonlocal options: %j', (...args) => {
    const result = run('publish-entity-publication.ts', args);
    expect(result.status).toBe(1); expect(result.stdout).toBe('');
    expect(result.stderr).toMatch(/REQUIRED_OPTION|INVALID_CLI_OPTION|EXPLICIT_LOCAL_TEST_TARGET_REQUIRED/);
  });
});
