import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { CASES, PACKAGE, labelFor } from '../cases';
import { sha256 } from '../pools';
import { loadNewCaseLabels, type ContentLabel, type Judgement } from './labels';

// PROSPECTIVE v1 — where each decision case's judgements come from. Proposed,
// not approved. Every source is hash-checked; nothing is read from the original
// protocol's label files except designated synthetic labels, which it only
// extends with constructed relevance.

const fileSha = (path: string) => sha256(readFileSync(path, 'utf8'));
const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8')) as T;
const EXT = resolve(PACKAGE, 'labels/extension-v1');

type ExtensionFile = { case_id: string; frozen_pool_sha256: string; labels: Array<Judgement> };
type ExtensionManifest = { rubric_sha256: string; extension_files_sha256: Record<string, string> };
type Overlay = { base_files_sha256: Record<string, string>; corrections: Array<{ id: string; file: string; current: string; proposed: string }> };

export const EXTENSION_V1_CASES = ['R2a-wc-snapshot-0730', 'R2b-wc-snapshot-0945', 'R2c-wc-snapshot-1200', 'H1-broad-western-cape', 'N1-no-province', 'J2-q1-with-distractors', 'K1-q2-message', 'K2-q2-with_previous'];
const OVERLAY_PATH = resolve(PACKAGE, 'labels/review/2026-09-13-proposed-corrections.json');

function extensionJudgements(caseId: string): Map<string, Judgement> {
  const manifest = readJson<ExtensionManifest>(resolve(EXT, 'manifest.json'));
  const path = resolve(EXT, `${caseId}.json`);
  if (fileSha(path) !== manifest.extension_files_sha256[caseId] || fileSha(resolve(EXT, 'RUBRIC.md')) !== manifest.rubric_sha256) {
    throw new Error(`EXTENSION_CHANGED: ${caseId}`);
  }
  const file = readJson<ExtensionFile>(path);
  if (file.frozen_pool_sha256 !== fileSha(resolve(PACKAGE, 'frozen/pools', `${caseId}.json`))) throw new Error(`EXTENSION_STALE: ${caseId}`);
  return new Map(file.labels.map((row) => [row.id, { id: row.id, label: row.label, relevance: row.relevance, passage_window: row.passage_window }]));
}

/** Applies the proposed content-class corrections (labels/review/) to a judgement map. Decision-neutral by design: tested, not assumed. */
function applyOverlay(caseId: string, judgements: Map<string, Judgement>): Map<string, Judgement> {
  const overlay = readJson<Overlay>(OVERLAY_PATH);
  const short = caseId.split('-')[0]!;
  const out = new Map(judgements);
  for (const fix of overlay.corrections) {
    if (!fix.file.startsWith('labels/extension-v1/')) continue;
    const open = fix.file.indexOf('{');
    const listed = open === -1 ? [] : fix.file.slice(open + 1, fix.file.indexOf('}', open)).split(',');
    if (!listed.includes(short)) continue;
    for (const [id, j] of out) {
      if (id.startsWith(fix.id.replace(/-$/, '')) && j.label === fix.current) out.set(id, { ...j, label: fix.proposed as ContentLabel });
    }
  }
  return out;
}

/** Synthetic cases: content labels are the designated ones; relevance follows the construction — the council decision reports local government in the named province, the appeals and the KwaZulu-Natal councillor story do not. */
function constructedJudgements(caseId: string, candidateIds: string[]): Map<string, Judgement> {
  const c = CASES.find((x) => x.id === caseId)!;
  return new Map(candidateIds.map((id) => {
    const label = labelFor(c, id)!;
    const relevant = id === 'council';
    return [id, { id, label, relevance: relevant ? 'relevant' : 'not_relevant', passage_window: relevant ? 'yes' : 'n/a' }];
  }));
}

/** J1's three articles are J2's Q1 rows with their original timestamps; their bodies are identical (checked in validation). */
function j1Judgements(): Map<string, Judgement> {
  const j2 = extensionJudgements('J2-q1-with-distractors');
  const ids = ['8f89a5b2-7c83-4de6-adc3-c3920cbfe3e8', '37ad03f3-9be8-4c39-8195-4b3083995e19', 'dccc1d36-06c8-44d0-8196-b4a70e1863f1'];
  return new Map(ids.map((id) => [id, j2.get(id)!]));
}

export type JudgementSource = 'new_case' | 'extension_v1' | 'extension_v1_with_proposed_corrections' | 'constructed' | 'extension_v1_j2_rows';

export function judgementsFor(caseId: string, candidateIds: string[], options: { applyProposedCorrections?: boolean } = {}): { source: JudgementSource; judgements: Map<string, Judgement> } {
  if (caseId.startsWith('P-')) return { source: 'new_case', judgements: loadNewCaseLabels(caseId) };
  if (/^S[1-5]-/.test(caseId)) return { source: 'constructed', judgements: constructedJudgements(caseId, candidateIds) };
  if (caseId === 'J1-q1-fixture') return { source: 'extension_v1_j2_rows', judgements: j1Judgements() };
  if (EXTENSION_V1_CASES.includes(caseId)) {
    const base = extensionJudgements(caseId);
    return options.applyProposedCorrections
      ? { source: 'extension_v1_with_proposed_corrections', judgements: applyOverlay(caseId, base) }
      : { source: 'extension_v1', judgements: base };
  }
  throw new Error(`NO_PROSPECTIVE_JUDGEMENTS: ${caseId} is not a prospective decision case`);
}
