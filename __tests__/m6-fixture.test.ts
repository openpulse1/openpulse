import { it,expect } from 'vitest';
import { readFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { seal } from '../scripts/retrieval/harness';
import { runEntityFixtures } from '../scripts/retrieval/entity-fixtures';

it('requires a sealed offline pack and records answers and missing evidence privately', () => {
  const dir = mkdtempSync(process.cwd()+'/node_modules/.m6-');
  const path = 'docs/retrieval/m6-fixture.json';
  expect(runEntityFixtures(path,dir+'/result',seal)).toEqual({ cases:23,failures:0 });
  const result = JSON.parse(readFileSync(dir+'/result','utf8'));
  expect(seal(result)).toBe(result.sha256);
  const byKey = Object.fromEntries(result.rows.map((row:{key:string})=>[row.key,row]));
  expect(byKey['correction-before'].answer).not.toEqual(byKey['correction-after'].answer);
  expect(byKey.suspended.answer).toContain('suspended');
  expect(byKey.acting.answer).toContain('acting');
  const changed = JSON.parse(readFileSync(path,'utf8'));
  changed.cases.pop();
  writeFileSync(dir+'/changed',JSON.stringify(changed));
  expect(()=>runEntityFixtures(dir+'/changed',dir+'/bad',seal)).toThrow('ENTITY_SEAL_MISMATCH');
});
