import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { sha256 } from '../pools';
import { PROSPECTIVE_DIR } from './cases';

// PROSPECTIVE v1 — case roles, fixed by rule before any Cohere output. The new
// cases' roles come from prospective-v1/selection-record.json (SELECTION.md
// applied mechanically). Nothing here is active without an approval record.

export type Role = 'improvement' | 'non_regression' | 'diagnostic';
export type ScopeEntry = { caseId: string; role: Role; provinceScoped: boolean; why: string };

type SelectionRecord = { cases: Record<string, { assignment: 'improvement' | 'non_regression' | 'excluded'; failed_rules: string[] }> };

const EXISTING: ScopeEntry[] = [
  { caseId: 'S1-synthetic-western_cape', role: 'non_regression', provinceScoped: true, why: 'synthetic; constructed relevance' },
  { caseId: 'S2-synthetic-gauteng', role: 'non_regression', provinceScoped: true, why: 'synthetic; constructed relevance' },
  { caseId: 'S3-synthetic-kwazulu_natal', role: 'non_regression', provinceScoped: true, why: 'synthetic; constructed relevance' },
  { caseId: 'S4-synthetic-wrong-province', role: 'non_regression', provinceScoped: true, why: 'synthetic wrong-province control; constructed relevance' },
  { caseId: 'S5-synthetic-beyond-cap', role: 'non_regression', provinceScoped: true, why: 'synthetic; constructed relevance' },
  { caseId: 'R1-q3r1-frozen', role: 'diagnostic', provinceScoped: true, why: 'Cohere output already observed (2026-09-12 calibration); 3 of 52 labelled; never relabelled' },
  { caseId: 'R2a-wc-snapshot-0730', role: 'non_regression', provinceScoped: true, why: 'extension v1 relevance, blind to Cohere' },
  { caseId: 'R2b-wc-snapshot-0945', role: 'non_regression', provinceScoped: true, why: 'extension v1 relevance, blind to Cohere' },
  { caseId: 'R2c-wc-snapshot-1200', role: 'non_regression', provinceScoped: true, why: 'extension v1 relevance, blind to Cohere' },
  { caseId: 'G1-gauteng-snapshot', role: 'diagnostic', provinceScoped: true, why: 'no question-specific relevance judgements; content labels only' },
  { caseId: 'H1-broad-western-cape', role: 'non_regression', provinceScoped: true, why: 'broad question: relevance, not content class, decides' },
  { caseId: 'N1-no-province', role: 'non_regression', provinceScoped: false, why: 'no province named: wrong-province check not applicable' },
  { caseId: 'J1-q1-fixture', role: 'non_regression', provinceScoped: true, why: 'Q1 figures; J2 extension rows' },
  { caseId: 'J2-q1-with-distractors', role: 'non_regression', provinceScoped: true, why: 'Q1 figures among distractors; extension v1' },
  { caseId: 'K1-q2-message', role: 'diagnostic', provinceScoped: true, why: 'Q2 follow-up: ranking only; answer rests on session history, not measured' },
  { caseId: 'K2-q2-with_previous', role: 'diagnostic', provinceScoped: true, why: 'Q2 follow-up: ranking only; answer rests on session history, not measured' },
];

export function prospectiveScope(): ScopeEntry[] {
  const selection = JSON.parse(readFileSync(resolve(PROSPECTIVE_DIR, 'selection-record.json'), 'utf8')) as SelectionRecord;
  const fresh: ScopeEntry[] = Object.entries(selection.cases)
    .flatMap(([caseId, v]) => (v.assignment === 'excluded' ? [] : [{ caseId, role: v.assignment, provinceScoped: true, why: `new case, SELECTION.md: ${v.assignment}` }]));
  return [...EXISTING, ...fresh];
}

export const APPROVAL_PATH = resolve(PROSPECTIVE_DIR, 'APPROVAL.json');

/** Refuses unless an explicit approval record names the exact protocol, rubric, selection and labels it approves. */
export function assertProspectiveApproved(): void {
  if (!existsSync(APPROVAL_PATH)) throw new Error('PROSPECTIVE_NOT_APPROVED: prospective-v1/APPROVAL.json does not exist');
  const approval = JSON.parse(readFileSync(APPROVAL_PATH, 'utf8')) as { approved_by?: string; protocol_sha256?: string; manifest_sha256?: string };
  const sha = (p: string) => sha256(readFileSync(resolve(PROSPECTIVE_DIR, p), 'utf8'));
  const problems: string[] = [];
  if (!approval.approved_by?.trim()) problems.push('no approver named');
  if (approval.protocol_sha256 !== sha('PROTOCOL.md')) problems.push('PROTOCOL.md differs from the approved version');
  if (approval.manifest_sha256 !== sha('manifest.json')) problems.push('manifest differs from the approved version');
  if (problems.length > 0) throw new Error(`PROSPECTIVE_NOT_APPROVED: ${problems.join('; ')}`);
}
