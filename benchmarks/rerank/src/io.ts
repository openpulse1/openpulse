import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { REPO, PACKAGE } from './cases';
import { sha256 } from './pools';

export const pathIn = (...parts: string[]) => resolve(PACKAGE, ...parts);

export function writeJson(path: string, value: unknown): string {
  mkdirSync(dirname(path), { recursive: true });
  const text = JSON.stringify(value, null, 2);
  writeFileSync(path, text);
  return sha256(text);
}

export const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8')) as T;
export const fileSha = (path: string): string => sha256(readFileSync(path, 'utf8'));
export const exists = existsSync;

/** Source files whose content defines what D1 and the assembly are. A frozen
 *  pool is only valid against the exact versions it was frozen with. */
export const DEFINING_SOURCES = [
  'lib/ai/agent-context.ts',
  'lib/ai/agent-prompt.ts',
  'lib/geo/tagger.ts',
  '__tests__/agent-eval/harness.ts',
];

export function definingHashes(): Record<string, string> {
  return Object.fromEntries(DEFINING_SOURCES.map((f) => [f, fileSha(resolve(REPO, f))]));
}

export type Manifest = { pools_sha256: Record<string, string>; defining_sources_sha256: Record<string, string> };

/** Loads a frozen pool only if it still matches the hash recorded when it was frozen. */
export function loadVerifiedPool<T>(caseId: string, manifest: Manifest): T {
  const path = pathIn('frozen/pools', `${caseId}.json`);
  if (fileSha(path) !== manifest.pools_sha256[caseId]) throw new Error(`POOL_HASH_MISMATCH: ${caseId}`);
  return readJson<T>(path);
}
