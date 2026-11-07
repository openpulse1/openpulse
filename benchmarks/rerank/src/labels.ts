import { CASES } from './cases';
import { exists, fileSha, pathIn, readJson } from './io';

// ORIGINAL PROTOCOL label gate. Reads only the sixteen pre-registered label
// files. Proposed labels (extension v1, prospective v1) live under
// src/prospective/ and never reach this gate, the measurement or the decision.

type LabelFile = { frozen_pool_sha256: string; labels: Array<{ id: string; label: string | null }> };
const ALLOWED_LABELS = new Set([
  'municipal_in_province', 'municipal_other_province', 'wrong_province_content',
  'geography_only', 'headline_only', 'q1_figures', 'other',
]);

export const ORIGINAL_LABEL_HASHES = 'labels/original-label-files.sha256.json';

function coverageProblems(file: LabelFile, expectedIds: string[]): string[] {
  const problems: string[] = [];
  const expected = new Set(expectedIds);
  const seen = new Set<string>();
  for (const row of file.labels) {
    if (seen.has(row.id)) problems.push(`duplicate candidate: ${row.id}`);
    if (!expected.has(row.id)) problems.push(`unknown candidate: ${row.id}`);
    if (row.label && !ALLOWED_LABELS.has(row.label)) problems.push(`invalid label for candidate: ${row.id}`);
    seen.add(row.id);
  }
  for (const id of expected) {
    if (!seen.has(id)) problems.push(`missing candidate: ${id}`);
  }
  return problems;
}

function immutabilityProblems(): string[] {
  const recorded = readJson<{ sha256: Record<string, string> }>(pathIn(ORIGINAL_LABEL_HASHES)).sha256;
  return CASES.filter((c) => exists(pathIn('labels', `${c.id}.json`)) && recorded[c.id] !== fileSha(pathIn('labels', `${c.id}.json`)))
    .map((c) => `${c.id}: original label file differs from its recorded hash`);
}

/** Hashes of the original label files as they stand now, for recording beside a live result. */
export function labelHashes(): Record<string, string> {
  return Object.fromEntries(CASES.filter((c) => exists(pathIn('labels', `${c.id}.json`))).map((c) => [c.id, fileSha(pathIn('labels', `${c.id}.json`))]));
}

/** Refuses a live run unless every case that requires full labels has them,
 *  against the exact frozen pool, and no original label file has changed since
 *  its hash was recorded. Labels are the pre-registration: they must exist
 *  before any Cohere output does. */
export function assertLabelsReady(poolHashes: Record<string, string>): void {
  const problems: string[] = [...immutabilityProblems()];
  for (const c of CASES.filter((x) => x.requiresFullLabels)) {
    const path = pathIn('labels', `${c.id}.json`);
    if (!exists(path)) { problems.push(`${c.id}: no label file`); continue; }
    const file = readJson<LabelFile>(path);
    if (file.frozen_pool_sha256 !== poolHashes[c.id]) problems.push(`${c.id}: labels made against a different pool`);
    const blank = file.labels.filter((l) => !l.label).length;
    if (blank > 0) problems.push(`${c.id}: ${blank} of ${file.labels.length} candidates unlabelled`);
    const poolPath = pathIn('frozen/pools', `${c.id}.json`);
    if (fileSha(poolPath) !== poolHashes[c.id]) {
      problems.push(`${c.id}: frozen pool hash mismatch`);
      continue;
    }
    const pool = readJson<{ candidates: Array<{ id: string }> }>(poolPath);
    problems.push(...coverageProblems(file, pool.candidates.map((row) => row.id)).map((problem) => `${c.id}: ${problem}`));
  }
  if (problems.length > 0) throw new Error(`LABELS_NOT_READY:\n  ${problems.join('\n  ')}`);
}
