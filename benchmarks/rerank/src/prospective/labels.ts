import { resolve } from 'node:path';
import { fileSha, readJson } from '../io';
import { PROSPECTIVE_DIR } from './cases';

// PROSPECTIVE v1 labels. Proposed, not approved. Nothing here is read by the
// original protocol's measurement, decision or live gate.

export type ContentLabel = 'municipal_in_province' | 'municipal_other_province' | 'wrong_province_content'
  | 'geography_only' | 'headline_only' | 'q1_figures' | 'other' | 'uncertain';
export type Relevance = 'relevant' | 'partial' | 'not_relevant' | 'uncertain';
export type PassageWindow = 'yes' | 'no' | 'partial' | 'n/a';
export type Judgement = { id: string; label: ContentLabel; relevance: Relevance; passage_window: PassageWindow };

export const WRONG_PROVINCE_FAMILY: ReadonlySet<ContentLabel> = new Set(['municipal_other_province', 'wrong_province_content']);

type Manifest = { rubric_sha256: string; selection_sha256: string; labels_sha256: Record<string, string> };
type LabelFile = { case_id: string; frozen_pool_sha256: string; rubric_sha256: string; blind_to_cohere: boolean; labels: Array<Judgement & { rationale: string }> };

/** A new case's label file, only if it and its rubric still hash as recorded before selection. */
export function loadNewCaseLabels(caseId: string): Map<string, Judgement> {
  const manifest = readJson<Manifest>(resolve(PROSPECTIVE_DIR, 'manifest.json'));
  const path = resolve(PROSPECTIVE_DIR, 'labels', `${caseId}.json`);
  const problems: string[] = [];
  if (fileSha(path) !== manifest.labels_sha256[caseId]) problems.push('label file differs from its recorded hash');
  if (fileSha(resolve(PROSPECTIVE_DIR, 'RUBRIC.md')) !== manifest.rubric_sha256) problems.push('rubric changed');
  const file = readJson<LabelFile>(path);
  if (file.frozen_pool_sha256 !== fileSha(resolve(PROSPECTIVE_DIR, 'pools', `${caseId}.json`))) problems.push('made against a different pool');
  if (!file.blind_to_cohere) problems.push('not recorded as blind to Cohere');
  if (problems.length > 0) throw new Error(`PROSPECTIVE_LABELS_CHANGED: ${caseId}: ${problems.join('; ')}`);
  return new Map(file.labels.map((row) => [row.id, { id: row.id, label: row.label, relevance: row.relevance, passage_window: row.passage_window }]));
}
