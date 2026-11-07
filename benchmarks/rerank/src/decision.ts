import { CASES } from './cases';
import type { Measurement } from './metrics';

// ORIGINAL PROTOCOL decision (pre-registered 2026-09-11). Its criteria are not
// replaced here. Two readings are reported side by side:
//  - `as_coded_2026_09_11`: the decision logic exactly as written that day;
//  - `with_repairs`: the same six rules with the documented implementation
//    repairs, which make the code do what the 2026-09-11 text says.
// Neither reading uses proposed labels or proposed criteria. The proposed
// prospective protocol is separate (src/prospective/) and not active.

export type Attempt = { ok: boolean; sent: boolean; bound_units: number; latency_ms: number | null; reason: string | null };
export type CaseResult = {
  case: string; D1: Measurement; C: Measurement | null; used: 'C' | 'D1_fallback'; fallback_reason: string | null;
  attempts: Attempt[];
  order_stability: { successful_attempts: number; distinct_orders: number };
};

/** What the run was supposed to be, so the decision can tell a complete run
 *  from a stopped, capped or partial one. */
export type RunIntegrity = { expectedCaseIds: string[]; plannedRepetitions: number; ledgerStopped: boolean };

export type Outcome = 'keep_D1' | 'inconclusive' | 'prefer_C_pending_production_latency';

const outcomeOf = (failures: string[], incomplete: string[]): Outcome => {
  if (failures.length > 0) return 'keep_D1';
  return incomplete.length > 0 ? 'inconclusive' : 'prefer_C_pending_production_latency';
};

type Measured = CaseResult & { C: Measurement };
const hasC = (r: CaseResult): r is Measured => r.C !== null && r.used === 'C';
const wrongProvince = (m: Measurement) => m.counts.municipal_other_province + m.counts.wrong_province_content;
const reasons = (attempts: Attempt[]) => [...new Set(attempts.map((a) => a.reason ?? 'unknown'))].join(', ');

/** Rules 1–4 for one case with a usable C result. Unchanged from 2026-09-11. */
function rules1to4(r: Measured): string[] {
  const failures: string[] = [];
  for (const [id, state] of Object.entries(r.C.required_improvement)) {
    if (state !== 'passage') failures.push(`${r.case}: rule 1, required improvement ${id} is ${state}`);
  }
  for (const [id, state] of Object.entries(r.C.must_keep_passage)) {
    if (state !== 'passage') failures.push(`${r.case}: rule 2, regression, ${id} is ${state}`);
  }
  if (wrongProvince(r.C) > wrongProvince(r.D1)) failures.push(`${r.case}: rule 3, wrong-province passages ${wrongProvince(r.D1)} -> ${wrongProvince(r.C)}`);
  if (r.C.counts.geography_only > r.D1.counts.geography_only) {
    failures.push(`${r.case}: rule 3, geography-only passages ${r.D1.counts.geography_only} -> ${r.C.counts.geography_only}`);
  }
  for (const g of r.C.known_geo_mistakes) {
    const before = r.D1.known_geo_mistakes.find((x) => x.id === g.id)?.state;
    if (g.state === 'passage' && before !== 'passage') failures.push(`${r.case}: rule 4, known geographic mistake ${g.id} gained a passage`);
  }
  return failures;
}

const municipal = (results: Measured[]) => results.filter((r) => CASES.find((c) => c.id === r.case)?.requiresFullLabels)
  .reduce((sum, r) => ({ D1: sum.D1 + r.D1.counts.municipal_in_province, C: sum.C + r.C.counts.municipal_in_province }), { D1: 0, C: 0 });

/** The 2026-09-11 decision logic as written: only returned cases are checked, a
 *  case with no C result is missing, and later-repetition fallbacks are not seen. */
export function asCoded20260911(results: CaseResult[]) {
  const failures: string[] = [];
  const missing: string[] = [];
  const measured: Measured[] = [];
  for (const r of results) {
    if (!hasC(r)) { missing.push(`${r.case}: ${r.fallback_reason ?? 'no C result'}`); continue; }
    failures.push(...rules1to4(r));
    measured.push(r);
  }
  const m = municipal(measured);
  if (m.C < m.D1) failures.push(`rule 5, municipal passages across fully labelled cases ${m.D1} -> ${m.C}`);
  return { outcome: outcomeOf(failures, missing), failures, missing, municipal_passages_fully_labelled: m };
}

type Rendered = Measurement['rendered'][number];
const passageIds = (m: Measurement) => new Set(m.rendered.filter((x) => x.state === 'passage').map((x) => x.id));

function unlabelledChanges(r: Measured): string[] {
  const info = new Map<string, Rendered>([...r.D1.rendered, ...r.C.rendered].map((x) => [x.id, x]));
  const before = passageIds(r.D1);
  const after = passageIds(r.C);
  const introduced = [...after].filter((id) => !before.has(id) && !info.get(id)!.label);
  const dropped = [...before].filter((id) => !after.has(id) && !info.get(id)!.label);
  return [
    ...(introduced.length > 0 ? [`${r.case}: C introduced unlabelled passage(s): ${introduced.join(', ')}`] : []),
    ...(dropped.length > 0 ? [`${r.case}: C dropped unlabelled passage(s): ${dropped.join(', ')}`] : []),
  ];
}

function caseCompleteness(r: CaseResult, plannedRepetitions: number): string[] {
  const incomplete: string[] = [];
  if (r.attempts.length !== plannedRepetitions) incomplete.push(`${r.case}: ${r.attempts.length} of ${plannedRepetitions} planned repetitions ran`);
  const refused = r.attempts.filter((a) => !a.ok && !a.sent);
  if (refused.length > 0) incomplete.push(`${r.case}: ${refused.length} attempt(s) refused before sending: ${reasons(refused)}`);
  if (!hasC(r)) incomplete.push(`${r.case}: no C result (${r.fallback_reason ?? 'none recorded'})`);
  return incomplete;
}

/** One returned case under the repaired reading. */
function repairedCase(r: CaseResult, plannedRepetitions: number) {
  const incomplete = caseCompleteness(r, plannedRepetitions);
  const failures: string[] = [];
  const reported: string[] = [];
  const fellBack = r.attempts.filter((a) => !a.ok && a.sent);
  if (fellBack.length > 0) failures.push(`${r.case}: rule 6, ${fellBack.length} unplanned fallback(s) after sending: ${reasons(fellBack)}`);
  if (r.order_stability.distinct_orders > 1) {
    reported.push(`${r.case}: ${r.order_stability.successful_attempts} successful repetitions returned ${r.order_stability.distinct_orders} different orders; C was measured from the first`);
  }
  if (hasC(r)) {
    failures.push(...rules1to4(r));
    reported.push(...unlabelledChanges(r));
  }
  return { failures, incomplete, reported };
}

/**
 * The six 2026-09-11 rules with implementation repairs only:
 *  - labels are counted from the hash-bound label files, not cases.ts alone
 *    (shared with `as_coded_2026_09_11`, through measurement);
 *  - a pre-registered case with no result, a stopped ledger, fewer than the
 *    planned repetitions, or an attempt refused before sending is a missing C
 *    result ("inconclusive — missing C results");
 *  - rule 6 is evaluated on every repetition, and a fallback after a request was
 *    sent is a rule failure ("keep_D1 — any failure"). The 2026-09-11 code
 *    classed an all-fallback case as missing instead, and did not see
 *    later-repetition fallbacks.
 * Order instability and unlabelled passage changes are reported, not decided:
 * the 2026-09-11 protocol read order stability without deciding on it.
 */
export function withRepairs(results: CaseResult[], run: RunIntegrity) {
  const failures: string[] = [];
  const incomplete: string[] = [];
  const reported: string[] = [];
  const measured: Measured[] = [];
  if (run.ledgerStopped) incomplete.push('ledger stopped during the run');
  const byCase = new Map<string, CaseResult>();
  for (const r of results) {
    if (!run.expectedCaseIds.includes(r.case)) { reported.push(`${r.case}: result for a case outside the pre-registered set, ignored`); continue; }
    if (byCase.has(r.case)) incomplete.push(`${r.case}: more than one result`);
    byCase.set(r.case, r);
  }
  for (const id of run.expectedCaseIds) {
    const r = byCase.get(id);
    if (!r) { incomplete.push(`${id}: no result (case not run)`); continue; }
    const one = repairedCase(r, run.plannedRepetitions);
    failures.push(...one.failures);
    incomplete.push(...one.incomplete);
    reported.push(...one.reported);
    if (hasC(r)) measured.push(r);
  }
  const m = municipal(measured);
  if (m.C < m.D1) failures.push(`rule 5, municipal passages across fully labelled cases ${m.D1} -> ${m.C}`);
  return { outcome: outcomeOf(failures, incomplete), failures, incomplete, reported, municipal_passages_fully_labelled: m };
}

/** The original protocol's result, both readings, and where they differ. */
export function decide(results: CaseResult[], run: RunIntegrity) {
  const as_coded_2026_09_11 = asCoded20260911(results);
  const with_repairs = withRepairs(results, run);
  return {
    protocol: 'original (pre-registered 2026-09-11)',
    outcome: with_repairs.outcome,
    with_repairs,
    as_coded_2026_09_11,
    readings_differ: as_coded_2026_09_11.outcome !== with_repairs.outcome,
    latency: 'not decided: local percentiles are descriptive; production p95 budget is provisional until measured from iad1',
  };
}
