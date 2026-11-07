import { existsSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CASES, type Case } from '../src/cases';
import { decide as decideOriginal } from '../src/decision';
import { fileSha, loadVerifiedPool, pathIn, readJson, type Manifest } from '../src/io';
import { assemble, measure } from '../src/metrics';
import type { FrozenPool } from '../src/pools';
import { variantContext } from '../src/ranking';
import * as io from '../src/io';
import { prospectiveCase, readCapture } from '../src/prospective/cases';
import { judgementsFor } from '../src/prospective/judgements';
import { loadNewCaseLabels } from '../src/prospective/labels';
import { change, decideProspective, delivered, evaluateCase, type AttemptRecord } from '../src/prospective/protocol';
import { APPROVAL_PATH, assertProspectiveApproved, prospectiveScope, type ScopeEntry } from '../src/prospective/scope';
import { selectNewCases } from '../src/prospective/selection';

// PROSPECTIVE v1 (PROPOSED, NOT APPROVED) on the complete evaluation path: real
// frozen pools, hash-checked judgements, the real evidence assembly and
// measurement. Only Cohere's order per repetition is supplied. The
// "demonstration scope" differs from the pre-registered scope in one respect,
// stated where used: H1 is designated an improvement case, because the
// pre-registered scope has no feasible improvement case and a positive must be
// shown reachable without weakening any evidence requirement.

const REPS = 5;
const capture = readCapture();
const original = () => readJson<Manifest>(pathIn('frozen/manifest.json'));
const caseOf = (id: string): Case => (id.startsWith('P-') ? prospectiveCase(id.split('-')[1]!, capture) : CASES.find((c) => c.id === id)!);
const pools = new Map<string, FrozenPool>();
const poolOf = (id: string): FrozenPool => {
  if (!pools.has(id)) {
    pools.set(id, id.startsWith('P-') ? readJson<FrozenPool>(pathIn('prospective-v1/pools', `${id}.json`)) : loadVerifiedPool<FrozenPool>(id, original()));
  }
  return pools.get(id)!;
};
const atInstant = <T>(iso: string, fn: () => T): T => { vi.useFakeTimers(); vi.setSystemTime(Date.parse(iso)); try { return fn(); } finally { vi.useRealTimers(); } };

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

const TIER_RANK: Record<string, number> = { local: 0, relevant: 1, out_of_area: 2 };
function d1Order(id: string): number[] {
  const context = atInstant(caseOf(id).instantUtc, () => variantContext(poolOf(id), 'D1'));
  return context.top_articles.map((a, i) => ({ a, i }))
    .sort((x, y) => (TIER_RANK[x.a.evidence_tier ?? ''] ?? 3) - (TIER_RANK[y.a.evidence_tier ?? ''] ?? 3) || (y.a.relevance_score ?? 0) - (x.a.relevance_score ?? 0) || x.i - y.i)
    .map((x) => x.i);
}
const tiers = (id: string) => atInstant(caseOf(id).instantUtc, () => new Map(variantContext(poolOf(id), 'D1').top_articles.map((a) => [a.id!, a.evidence_tier])));
const indexOf = (id: string, prefix: string) => poolOf(id).candidates.findIndex((x) => x.id.startsWith(prefix));

const ok = (order: number[]): AttemptRecord => ({ ok: true, sent: true, reason: null, latency_ms: 900, bound_units: 2, order });
const reps = (order: number[]) => Array.from({ length: REPS }, () => ok(order));

/** Relevance-first order (a within-tier oracle); ties keep D1's order. */
function relevanceFirst(id: string, applyProposedCorrections = false): number[] {
  const { judgements } = judgementsFor(id, poolOf(id).candidates.map((x) => x.id), { applyProposedCorrections });
  const rank = (i: number) => {
    const j = judgements.get(poolOf(id).candidates[i]!.id)!;
    if (j.relevance === 'relevant' && j.passage_window === 'yes') return 0;
    if (j.relevance === 'relevant') return 1;
    return j.relevance === 'partial' ? 2 : 3;
  };
  const base = d1Order(id);
  return [...base].sort((x, y) => rank(x) - rank(y) || base.indexOf(x) - base.indexOf(y));
}

type Plan = Record<string, AttemptRecord[]>;
function evaluate(scope: ScopeEntry[], plan: Plan, options: { applyProposedCorrections?: boolean; ledgerStopped?: boolean } = {}) {
  const evaluations = scope.filter((s) => s.role !== 'diagnostic').map((s) => {
    const pool = poolOf(s.caseId);
    const { judgements } = judgementsFor(s.caseId, pool.candidates.map((x) => x.id), options);
    return atInstant(caseOf(s.caseId).instantUtc, () => evaluateCase(s, caseOf(s.caseId), pool, judgements, plan[s.caseId] ?? reps(d1Order(s.caseId)), REPS));
  });
  return decideProspective(evaluations, scope, { ledgerStopped: options.ledgerStopped ?? false });
}

const H1 = 'H1-broad-western-cape';
const demonstrationScope = () => prospectiveScope().map((s) => (s.caseId === H1 ? { ...s, role: 'improvement' as const, why: 'DEMONSTRATION ONLY: designated improvement to show a positive is reachable' } : s));

describe('prospective v1: the new case, selected by rule', () => {
  it('reproduces the recorded selection from the hashed pools and labels', () => {
    const recomputed = selectNewCases(atInstant);
    expect(recomputed).toEqual(readJson(pathIn('prospective-v1/selection-record.json')));
    const assignments = Object.fromEntries(Object.entries(recomputed.cases).map(([k, v]) => [k.split('-')[1], [(v as { assignment: string }).assignment, (v as { failed_rules: string[] }).failed_rules.join('+')]]));
    expect(assignments).toEqual({
      western_cape: ['non_regression', ''], gauteng: ['non_regression', ''], kwazulu_natal: ['non_regression', ''], eastern_cape: ['non_regression', ''],
      free_state: ['excluded', 'S3'], limpopo: ['excluded', 'S3'], mpumalanga: ['excluded', 'S1+S2+S3'], northern_cape: ['excluded', 'S1+S2'],
    });
    expect(recomputed.excluded_before_freezing).toEqual([{ id: 'P-north_west-20260912T2311Z', province: 'north_west', rows: 3, excluded: ['X2'] }]);
  });

  it('finds no defensible improvement case: the only undelivered reportable municipal articles are unreachable within D1\'s tiers or excluded by rule', () => {
    const record = readJson<{ cases: Record<string, { assignment: string; S4_headroom_not_delivered_by_D1: Array<{ d1_tier: string }> }> }>(pathIn('prospective-v1/selection-record.json'));
    expect(Object.values(record.cases).filter((v) => v.assignment === 'improvement')).toEqual([]);
    expect(record.cases['P-free_state-20260912T2311Z']!.S4_headroom_not_delivered_by_D1).toEqual([expect.objectContaining({ d1_tier: 'out_of_area' })]);
    // The Gauteng Pikitup teaser is reportable but under S2's 400 characters, and sits in the recency tier.
    const gauteng = 'P-gauteng-20260912T2311Z';
    expect(tiers(gauteng).get(poolOf(gauteng).candidates[indexOf(gauteng, '5f4743d6')]!.id)).toBe('recency');
    const asIfImprovement = evaluate(prospectiveScope().map((s) => (s.caseId === gauteng ? { ...s, role: 'improvement' as const } : s)), {});
    expect(asIfImprovement.categories.evidence.infeasible_improvement_cases).toEqual([gauteng]);
  });

  it('refuses new-case labels that differ from the hashes recorded before selection', () => {
    const sha = io.fileSha;
    const spy = vi.spyOn(io, 'fileSha').mockImplementation((p: string) => (p.endsWith('labels/P-gauteng-20260912T2311Z.json') ? 'changed' : sha(p)));
    try {
      expect(() => loadNewCaseLabels('P-gauteng-20260912T2311Z')).toThrow(/PROSPECTIVE_LABELS_CHANGED/);
    } finally {
      spy.mockRestore();
    }
  });

  it('records no overlap with any previously observed article, and the overlap record is the hashed one', () => {
    const manifest = readJson<{ overlap_sha256: string }>(pathIn('prospective-v1/manifest.json'));
    expect(fileSha(pathIn('prospective-v1/pools/overlap.json'))).toBe(manifest.overlap_sha256);
    expect(readJson<{ overlapping_candidates: object }>(pathIn('prospective-v1/pools/overlap.json')).overlapping_candidates).toEqual({});
  });
});

describe('prospective v1: every decision path is reachable on real data', () => {
  it('pre-registered scope at D1\'s own order: non-regression only, because no feasible improvement case exists', () => {
    const d = evaluate(prospectiveScope(), {});
    expect(d.outcome).toBe('non_regression_only');
    expect(d.categories.evidence.feasible_improvement_cases).toEqual([]);
    expect(d.categories.evidence.regressed).toEqual([]);
    expect(d.diagnostics.map((x) => x.case)).toEqual(['R1-q3r1-frozen', 'G1-gauteng-snapshot', 'K1-q2-message', 'K2-q2-with_previous']);
  });

  it('justified positive (demonstration scope): a within-tier relevance-first order improves H1 in every repetition; nothing else regresses', () => {
    const order = relevanceFirst(H1);
    const d = evaluate(demonstrationScope(), { [H1]: reps(order) });
    expect(d.outcome).toBe('improvement_supported');
    expect(d.categories.evidence.feasible_improvement_cases).toEqual([H1]);
    const pool = poolOf(H1);
    const { judgements } = judgementsFor(H1, pool.candidates.map((x) => x.id));
    const [before, after] = atInstant(caseOf(H1).instantUtc, () => [undefined, order].map((o) => {
      const ctx = o ? variantContext(pool, 'C', o) : variantContext(pool, 'D1');
      return delivered(measure(caseOf(H1), pool, ctx, assemble(ctx)), pool, judgements, true);
    }));
    expect(change(before!, after!, 'relevant')!.lo).toBeGreaterThan(0);
    expect(change(before!, after!, 'noise')!.hi).toBeLessThanOrEqual(0);
  });

  it('negative (regression): one repetition that pushes R2a\'s relevant campaign story out of the request fails the case', () => {
    const r2a = 'R2a-wc-snapshot-0730';
    const t2 = indexOf(r2a, 'a63e2634');
    const demoted = [...d1Order(r2a).filter((i) => i !== t2), t2];
    const plan = { [H1]: reps(relevanceFirst(H1)), [r2a]: [ok(d1Order(r2a)), ok(d1Order(r2a)), ok(demoted), ok(d1Order(r2a)), ok(d1Order(r2a))] };
    const d = evaluate(demonstrationScope(), plan);
    expect(d.outcome).toBe('no_improvement_or_regression');
    expect(d.categories.evidence.regressed).toEqual([r2a]);
    expect(d.categories.stability[r2a]).toMatchObject({ distinct_orders: 2, distinct_delivered_passage_sets: 2 });
  });

  it('negative (no gain): C agreeing with D1 on the feasible improvement case proves no improvement', () => {
    const d = evaluate(demonstrationScope(), {});
    expect(d.outcome).toBe('no_improvement_or_regression');
    expect(d.categories.evidence.verdicts[H1]).toBe('not_improved');
  });

  it('inconclusive (unknown judgement decides): whether an uncertain article is noise cannot be settled, so the case is unresolved', () => {
    const ec = 'P-eastern_cape-20260912T2311Z';
    const pool = poolOf(ec);
    const unknown = indexOf(ec, '66c772a1');       // uncertain content and relevance, local tier
    const displaced = indexOf(ec, 'b7968c0c');     // not relevant, local tier, delivered by D1
    const t = tiers(ec);
    expect(t.get(pool.candidates[unknown]!.id)).toBe(t.get(pool.candidates[displaced]!.id));
    const base = d1Order(ec);
    const swapped = [...base];
    swapped[base.indexOf(displaced)] = unknown;
    swapped[base.indexOf(unknown)] = displaced;
    const d = evaluate(prospectiveScope(), { [ec]: reps(swapped) });
    expect(d.categories.evidence.verdicts[ec]).toBe('unresolved');
    expect(d.categories.evidence.regressed).toEqual([]);
    expect(d.outcome).toBe('inconclusive');
  });

  it('a short article that frees budget for a certain not-relevant passage is a proven noise increase, not an unknown', () => {
    const ec = 'P-eastern_cape-20260912T2311Z';
    const unknown = indexOf(ec, '66c772a1');
    const relevant = indexOf(ec, '5cd287d8');
    const swapped = [unknown, ...d1Order(ec).filter((i) => i !== unknown && i !== relevant), relevant];
    const d = evaluate(prospectiveScope(), { [ec]: reps(swapped) });
    expect(d.categories.evidence.verdicts[ec]).toBe('regressed');
  });

  it('inconclusive (execution): a fallback after sending blocks the positive without turning it negative', () => {
    const order = relevanceFirst(H1);
    const plan = { [H1]: [ok(order), { ok: false, sent: true, reason: 'timeout', latency_ms: 3_000, bound_units: 2, order: null }, ok(order), ok(order), ok(order)] };
    const d = evaluate(demonstrationScope(), plan);
    expect(d.outcome).toBe('inconclusive');
    expect(d.categories.execution).toEqual({ clean: false, sent_failures: [`${H1}: timeout`] });
    expect(d.categories.evidence.regressed).toEqual([]);
  });

  it('inconclusive (completeness): a missing repetition or a stopped ledger blocks the positive', () => {
    const order = relevanceFirst(H1);
    expect(evaluate(demonstrationScope(), { [H1]: reps(order).slice(0, 4) }).outcome).toBe('inconclusive');
    expect(evaluate(demonstrationScope(), { [H1]: reps(order) }, { ledgerStopped: true }).outcome).toBe('inconclusive');
  });

  it('different orders are not different evidence: two orders delivering the same passages keep the positive', () => {
    const order = relevanceFirst(H1);
    const tail = order.slice(-2);
    const permuted = [...order.slice(0, -2), tail[1]!, tail[0]!];
    const d = evaluate(demonstrationScope(), { [H1]: [ok(order), ok(permuted), ok(order), ok(permuted), ok(order)] });
    expect(d.outcome).toBe('improvement_supported');
    expect(d.categories.stability[H1]).toMatchObject({ distinct_orders: 2, distinct_delivered_passage_sets: 1 });
  });
});

describe('prospective v1: the conflicts it resolves', () => {
  it('geography-only is not irrelevant to a broad question: prospective relevance credits it; the original rule 3 cannot see it with H1\'s five labels', () => {
    const pool = poolOf(H1);
    const { judgements } = judgementsFor(H1, pool.candidates.map((x) => x.id));
    const base = d1Order(H1);
    const geographic = base.filter((i) => { const j = judgements.get(pool.candidates[i]!.id)!; return j.relevance !== 'not_relevant' && j.label === 'geography_only'; })
      .sort((x, y) => (pool.candidates[x]!.row.content ?? '').length - (pool.candidates[y]!.row.content ?? '').length);
    const order = [...geographic, ...base.filter((i) => !geographic.includes(i))];
    const prospective = evaluate(prospectiveScope(), { [H1]: reps(order) });
    expect(prospective.categories.evidence.verdicts[H1]).toBe('non_regressed');

    const c = caseOf(H1);
    const originalResult = atInstant(c.instantUtc, () => ({
      case: H1, D1: measure(c, pool, variantContext(pool, 'D1'), assemble(variantContext(pool, 'D1'))),
      C: measure(c, pool, variantContext(pool, 'C', order), assemble(variantContext(pool, 'C', order))),
      used: 'C' as const, fallback_reason: null, attempts: Array.from({ length: REPS }, () => ({ ok: true, sent: true, bound_units: 2, latency_ms: 900, reason: null })),
      order_stability: { successful_attempts: REPS, distinct_orders: 1 },
    }));
    const originalDecision = decideOriginal([originalResult], { expectedCaseIds: [H1], plannedRepetitions: REPS, ledgerStopped: false }).with_repairs;
    expect(originalDecision.failures).toEqual([]);
    expect(originalDecision.reported.join('\n')).toMatch(/H1-broad-western-cape: C introduced unlabelled passage/);
  });

  it('R1 is diagnostic: its observed calibration order cannot move the prospective outcome', () => {
    expect(prospectiveScope().find((s) => s.caseId === 'R1-q3r1-frozen')!.role).toBe('diagnostic');
    const order = relevanceFirst(H1);
    const d = evaluate(demonstrationScope(), { [H1]: reps(order), 'R1-q3r1-frozen': reps([]) });
    expect(d.outcome).toBe('improvement_supported');
  });

  it('a truncated relevant passage is possible evidence, not certain evidence', () => {
    const k1 = 'K1-q2-message';
    const pool = poolOf(k1);
    const { judgements } = judgementsFor(k1, pool.candidates.map((x) => x.id));
    const c = caseOf(k1);
    const out = atInstant(c.instantUtc, () => { const ctx = variantContext(pool, 'C', relevanceFirst(k1)); return delivered(measure(c, pool, ctx, assemble(ctx)), pool, judgements, true); });
    expect(out.items['8f89a5b2-7c83-4de6-adc3-c3920cbfe3e8']!.relevant).toEqual({ lo: 0, hi: 1 });
  });

  it('the proposed content-class corrections are decision-neutral: identical outcomes and verdicts with and without them', () => {
    const r2a = 'R2a-wc-snapshot-0730';
    const t2 = indexOf(r2a, 'a63e2634');
    const scenarios: Plan[] = [
      {},
      { [H1]: reps(relevanceFirst(H1)) },
      { [H1]: reps(relevanceFirst(H1)), [r2a]: reps([...d1Order(r2a).filter((i) => i !== t2), t2]) },
    ];
    const h1 = judgementsFor(H1, poolOf(H1).candidates.map((x) => x.id), { applyProposedCorrections: true }).judgements;
    expect(h1.get(poolOf(H1).candidates[indexOf(H1, 'c39b154c')]!.id)!.label, 'the overlay must actually change labels').toBe('other');
    for (const plan of scenarios) {
      const without = evaluate(demonstrationScope(), plan);
      const withCorrections = evaluate(demonstrationScope(), plan, { applyProposedCorrections: true });
      expect(withCorrections.outcome).toBe(without.outcome);
      expect(withCorrections.categories.evidence.verdicts).toEqual(without.categories.evidence.verdicts);
    }
  });

  it('J1 reuses J2 judgements only for byte-identical article bodies', () => {
    const j1 = poolOf('J1-q1-fixture');
    const j2 = poolOf('J2-q1-with-distractors');
    for (const x of j1.candidates) {
      const twin = j2.candidates.find((y) => y.id === x.id)!;
      expect([twin.row.title, twin.row.content]).toEqual([x.row.title, x.row.content]);
    }
  });
});

describe('prospective v1: not active without approval', () => {
  it('refuses while no approval record exists', () => {
    expect(existsSync(APPROVAL_PATH)).toBe(false);
    expect(() => assertProspectiveApproved()).toThrow(/PROSPECTIVE_NOT_APPROVED/);
  });
});
