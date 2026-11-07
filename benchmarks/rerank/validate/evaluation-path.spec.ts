import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CASES, type Case } from '../src/cases';
import { decide, type CaseResult } from '../src/decision';
import { loadVerifiedPool, pathIn, readJson, type Manifest } from '../src/io';
import { assemble, measure, type Measurement } from '../src/metrics';
import type { FrozenPool } from '../src/pools';
import { variantContext } from '../src/ranking';

// ORIGINAL PROTOCOL on the complete evaluation path: frozen pools, the
// pre-registered label files, the real evidence assembly and measurement, and
// the original decision. Only the Cohere order is supplied, as a live response
// would supply it. These report what the ORIGINAL criteria conclude; they do
// not endorse those conclusions.

const PREFER = 'prefer_C_pending_production_latency';
const caseById = (id: string) => CASES.find((c) => c.id === id)!;
const pools = new Map<string, FrozenPool>();
const poolOf = (c: Case) => {
  if (!pools.has(c.id)) pools.set(c.id, loadVerifiedPool<FrozenPool>(c.id, readJson<Manifest>(pathIn('frozen/manifest.json'))));
  return pools.get(c.id)!;
};

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

function measured(c: Case, order?: number[]): Measurement {
  const pool = poolOf(c);
  vi.useFakeTimers(); vi.setSystemTime(Date.parse(c.instantUtc));
  const context = order ? variantContext(pool, 'C', order) : variantContext(pool, 'D1');
  const m = measure(c, pool, context, assemble(context));
  vi.useRealTimers();
  return m;
}

const TIER_RANK: Record<string, number> = { local: 0, relevant: 1, out_of_area: 2 };
function d1Order(c: Case): number[] {
  vi.useFakeTimers(); vi.setSystemTime(Date.parse(c.instantUtc));
  const context = variantContext(poolOf(c), 'D1');
  vi.useRealTimers();
  return context.top_articles.map((a, i) => ({ a, i }))
    .sort((x, y) => (TIER_RANK[x.a.evidence_tier ?? ''] ?? 3) - (TIER_RANK[y.a.evidence_tier ?? ''] ?? 3)
      || (y.a.relevance_score ?? 0) - (x.a.relevance_score ?? 0) || x.i - y.i)
    .map((x) => x.i);
}

function result(c: Case, order: number[]): CaseResult {
  return {
    case: c.id, D1: measured(c), C: measured(c, order), used: 'C', fallback_reason: null,
    attempts: Array.from({ length: 5 }, () => ({ ok: true, sent: true, bound_units: 2, latency_ms: 1_000, reason: null })),
    order_stability: { successful_attempts: 5, distinct_orders: 1 },
  };
}
const run = { expectedCaseIds: CASES.map((c) => c.id), plannedRepetitions: 5, ledgerStopped: false };
const R1 = 'R1-q3r1-frozen';
const fullRun = (orders: Record<string, number[]>) => CASES.map((c) => result(c, orders[c.id] ?? d1Order(c)));

describe('original protocol on real pools and pre-registered labels', () => {
  it('R1 under the reconstructed calibration order: rule 1 is met by allocation, and the unlabelled changes are reported, not decided', () => {
    const c = caseById(R1);
    const pool = poolOf(c);
    type Calibration = { results: Array<{ C: { rendered: Array<{ provenance: { url: string } }> } }> };
    const cal = readJson<Calibration>(pathIn('out/calibration.json')).results[0]!;
    const byUrl = new Map(pool.candidates.map((x, i) => [x.url, i]));
    const shown = cal.C.rendered.map((r) => byUrl.get(r.provenance.url)!);
    const d = decide(fullRun({ [R1]: [...shown, ...d1Order(c).filter((i) => !shown.includes(i))] }), run);
    expect(d.with_repairs.failures).toEqual([]);
    expect(d.with_repairs.outcome).toBe(PREFER);
    expect(d.as_coded_2026_09_11.outcome).toBe(PREFER);
    expect(d.with_repairs.reported.join('\n')).toMatch(/R1-q3r1-frozen: C introduced unlabelled passage\(s\): .*a64427ca/);
    expect(d.with_repairs.reported.join('\n')).toMatch(/R1-q3r1-frozen: C dropped unlabelled passage\(s\): 17a0b677/);
  });

  it('R1 at D1\'s own order fails rule 1', () => {
    const d = decide(fullRun({}), run);
    expect(d.with_repairs.outcome).toBe('keep_D1');
    expect(d.with_repairs.failures).toEqual([`${R1}: rule 1, required improvement 198505ac is without_passage`]);
  });

  it('a genuine regression fails: R2a\'s housing decision below the cut', () => {
    const c = caseById('R2a-wc-snapshot-0730');
    const t1 = poolOf(c).candidates.findIndex((x) => x.id.startsWith('b73b80a2'));
    const d = decide(fullRun({ [c.id]: [...d1Order(c).filter((i) => i !== t1), t1] }), run);
    expect(d.with_repairs.outcome).toBe('keep_D1');
    expect(d.with_repairs.failures).toContain(`${c.id}: rule 2, regression, b73b80a2-52e0-4dc9-a482-a970ba1ab0be is not_in_request`);
  });
});
