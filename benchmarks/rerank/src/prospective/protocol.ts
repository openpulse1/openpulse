import { buildArticleExcerpt, RELEVANT_ARTICLE_EXCERPT_MAX_CHARS } from '@/lib/ai/agent-context';
import type { Case } from '../cases';
import { assemble, describeLatency, measure, type Measurement } from '../metrics';
import type { FrozenPool } from '../pools';
import { variantContext } from '../ranking';
import { WRONG_PROVINCE_FAMILY, type Judgement } from './labels';
import type { ScopeEntry } from './scope';

// PROSPECTIVE v1 — evaluation (see prospective-v1/PROTOCOL.md). PROPOSED, NOT
// APPROVED, NOT ACTIVE. The endpoint is evidence delivered into the assembled
// request: passages, judged against the case's own question. Four categories
// are kept apart: completeness and execution, evidence delivery, ranking
// stability, latency and cost.

export type Bounds = { lo: number; hi: number };
type Contribution = { relevant: Bounds; noise: Bounds; wrong: Bounds | null };
/** What one assembled request delivered: per passage, what it can contribute given unknown judgements. */
export type Delivered = { passages: string[]; items: Record<string, Contribution> };

export type AttemptRecord = { ok: boolean; sent: boolean; reason: string | null; latency_ms: number | null; bound_units: number; order: number[] | null };

const bounds = (lo: boolean, hi: boolean): Bounds => ({ lo: lo ? 1 : 0, hi: hi ? 1 : 0 });

/**
 * Bounds, not guesses. An `uncertain` judgement is unknown: it may be relevant
 * evidence or noise, so it spans both. A relevant article is certain evidence
 * only if its deciding content lies in the window AND the whole window was
 * delivered; a partial window or a truncated passage is possible evidence.
 * Partial relevance is neither evidence nor noise.
 */
export function delivered(m: Measurement, pool: FrozenPool, judgements: Map<string, Judgement>, provinceScoped: boolean): Delivered {
  const windowChars = new Map(pool.candidates.map((x) => [x.id, (buildArticleExcerpt(x.row, RELEVANT_ARTICLE_EXCERPT_MAX_CHARS).excerpt ?? '').length]));
  const out: Delivered = { passages: [], items: {} };
  for (const p of m.rendered.filter((x) => x.state === 'passage')) {
    const j = judgements.get(p.id);
    if (!j) throw new Error(`UNJUDGED_PASSAGE: ${p.id}`);
    out.passages.push(p.id);
    const wholeWindow = (p.passage_chars ?? 0) >= Math.min(RELEVANT_ARTICLE_EXCERPT_MAX_CHARS, windowChars.get(p.id) ?? Infinity);
    const relevant = j.relevance === 'relevant';
    const unknown = j.relevance === 'uncertain';
    const wrong = WRONG_PROVINCE_FAMILY.has(j.label);
    out.items[p.id] = {
      relevant: bounds(relevant && j.passage_window === 'yes' && wholeWindow, unknown || (relevant && (j.passage_window === 'yes' || j.passage_window === 'partial'))),
      noise: bounds(j.relevance === 'not_relevant', j.relevance === 'not_relevant' || unknown),
      wrong: provinceScoped ? bounds(wrong, wrong || j.label === 'uncertain') : null,
    };
  }
  out.passages.sort();
  return out;
}

const same = (a: Bounds | null, b: Bounds | null) => a?.lo === b?.lo && a?.hi === b?.hi;

/**
 * The change from D1 to C in one dimension, bounded. A passage both deliver with
 * the same possible contribution cancels: its unknown resolves the same way in
 * both requests. Every other passage adds its own bounds, and where both deliver
 * it differently (e.g. truncated in one), the difference is bounded both ways.
 */
export function change(d1: Delivered, c: Delivered, dimension: keyof Contribution): Bounds | null {
  if (Object.values({ ...d1.items, ...c.items }).some((x) => x[dimension] === null)) return null;
  const zero: Bounds = { lo: 0, hi: 0 };
  let lo = 0;
  let hi = 0;
  for (const id of new Set([...Object.keys(d1.items), ...Object.keys(c.items)])) {
    const before = d1.items[id]?.[dimension] ?? zero;
    const after = c.items[id]?.[dimension] ?? zero;
    if (d1.items[id] && c.items[id] && same(before, after)) continue;
    lo += after.lo - before.hi;
    hi += after.hi - before.lo;
  }
  return { lo, hi };
}

export type EvidenceVerdict = 'improved' | 'non_regressed' | 'regressed' | 'unresolved';
export type HarmVerdict = 'not_increased' | 'increased' | 'unresolved' | 'not_applicable';

/** Proven only when it holds whichever way every unknown resolves. */
export function evidenceVerdict(delta: Bounds): EvidenceVerdict {
  if (delta.lo > 0) return 'improved';
  if (delta.hi < 0) return 'regressed';
  return delta.lo >= 0 ? 'non_regressed' : 'unresolved';
}
export function harmVerdict(delta: Bounds | null): HarmVerdict {
  if (!delta) return 'not_applicable';
  if (delta.lo > 0) return 'increased';
  return delta.hi <= 0 ? 'not_increased' : 'unresolved';
}

export type RepVerdict = {
  repetition: number; kind: 'cohere' | 'fallback_to_D1' | 'refused';
  evidence: EvidenceVerdict | null; noise: HarmVerdict | null; wrong_province: HarmVerdict | null;
  no_gain_proven: boolean | null; passages: string[] | null;
};

export type CaseVerdict = 'improved' | 'not_improved' | 'non_regressed' | 'regressed' | 'unresolved';

const JUDGEMENT_RANK = (j: Judgement): number => {
  if (j.relevance === 'relevant' && j.passage_window === 'yes') return 0;
  if (j.relevance === 'relevant') return 1;
  if (j.relevance === 'partial') return 2;
  return j.relevance === 'uncertain' ? 3 : 4;
};

function measureAt(c: Case, pool: FrozenPool, order?: number[]): Measurement {
  const context = order ? variantContext(pool, 'C', order) : variantContext(pool, 'D1');
  return measure(c, pool, context, assemble(context));
}

function repVerdict(repetition: number, a: AttemptRecord, measureC: (order: number[]) => Delivered, d1: Delivered): RepVerdict {
  if (!a.sent) return { repetition, kind: 'refused', evidence: null, noise: null, wrong_province: null, no_gain_proven: null, passages: null };
  if (!a.ok || !a.order) {
    return { repetition, kind: 'fallback_to_D1', evidence: 'non_regressed', noise: 'not_increased', wrong_province: harmVerdict(change(d1, d1, 'wrong')), no_gain_proven: null, passages: d1.passages };
  }
  const c = measureC(a.order);
  const relevant = change(d1, c, 'relevant')!;
  return {
    repetition, kind: 'cohere', evidence: evidenceVerdict(relevant), noise: harmVerdict(change(d1, c, 'noise')),
    wrong_province: harmVerdict(change(d1, c, 'wrong')), no_gain_proven: relevant.hi <= 0, passages: c.passages,
  };
}

function aggregate(role: ScopeEntry['role'], reps: RepVerdict[], plannedRepetitions: number): CaseVerdict {
  const cohere = reps.filter((r) => r.kind === 'cohere');
  const harmed = (r: RepVerdict) => r.evidence === 'regressed' || r.noise === 'increased' || r.wrong_province === 'increased';
  if (cohere.some(harmed)) return 'regressed';
  const safe = (r: RepVerdict) => (r.evidence === 'improved' || r.evidence === 'non_regressed') && r.noise === 'not_increased' && r.wrong_province !== 'increased' && r.wrong_province !== 'unresolved';
  const complete = reps.length === plannedRepetitions && reps.every((r) => r.kind !== 'refused');
  if (role === 'improvement') {
    if (complete && cohere.length === plannedRepetitions && cohere.every((r) => r.no_gain_proven)) return 'not_improved';
    if (complete && cohere.length === plannedRepetitions && cohere.every((r) => r.evidence === 'improved' && safe(r))) return 'improved';
    return 'unresolved';
  }
  return complete && reps.every(safe) ? 'non_regressed' : 'unresolved';
}

export type CaseEvaluation = ReturnType<typeof evaluateCase>;

/** One case: D1 once, C per repetition, all on the real assembly path at the case's instant. The caller owns the clock. */
export function evaluateCase(entry: ScopeEntry, c: Case, pool: FrozenPool, judgements: Map<string, Judgement>, attempts: AttemptRecord[], plannedRepetitions: number) {
  const missing = pool.candidates.filter((x) => !judgements.has(x.id)).map((x) => x.id);
  if (entry.role !== 'diagnostic' && missing.length > 0) throw new Error(`INCOMPLETE_JUDGEMENTS: ${c.id} has ${missing.length} unjudged candidates`);
  const d1 = delivered(measureAt(c, pool), pool, judgements, entry.provinceScoped);
  const cache = new Map<string, Delivered>();
  const measureC = (order: number[]) => {
    const key = order.join(',');
    if (!cache.has(key)) cache.set(key, delivered(measureAt(c, pool, order), pool, judgements, entry.provinceScoped));
    return cache.get(key)!;
  };
  const reps = attempts.map((a, i) => repVerdict(i + 1, a, measureC, d1));

  // Feasibility is fixed by labels and D1's tiers alone: can ANY order within
  // D1's tiers deliver more certain relevant evidence than D1 delivers at best?
  // An improvement case that fails it cannot show improvement whatever C does,
  // and is judged for non-regression instead.
  let feasibility: { oracle_change: Bounds; feasible: boolean } | null = null;
  if (entry.role === 'improvement') {
    const base = pool.candidates.map((_, i) => i);
    const oracle = [...base].sort((x, y) => JUDGEMENT_RANK(judgements.get(pool.candidates[x]!.id)!) - JUDGEMENT_RANK(judgements.get(pool.candidates[y]!.id)!) || x - y);
    const oracleChange = change(d1, measureC(oracle), 'relevant')!;
    feasibility = { oracle_change: oracleChange, feasible: oracleChange.lo > 0 };
  }
  const effectiveRole = entry.role === 'improvement' && !feasibility?.feasible ? 'non_regression' : entry.role;

  const okOrders = attempts.filter((a) => a.ok && a.order).map((a) => a.order!.join(','));
  const passageSets = reps.filter((r) => r.kind === 'cohere').map((r) => r.passages!.join(','));
  return {
    case: c.id, role: entry.role, effective_role: effectiveRole,
    completeness: {
      planned: plannedRepetitions, recorded: attempts.length,
      refused: attempts.filter((a) => !a.sent).map((a) => a.reason ?? 'unknown'),
      complete: attempts.length === plannedRepetitions && attempts.every((a) => a.sent),
    },
    execution: { sent_failures: attempts.filter((a) => a.sent && !a.ok).map((a) => a.reason ?? 'unknown') },
    evidence: { D1: d1, repetitions: reps, verdict: aggregate(effectiveRole, reps, plannedRepetitions), feasibility },
    stability: {
      successful_repetitions: okOrders.length, distinct_orders: new Set(okOrders).size, distinct_delivered_passage_sets: new Set(passageSets).size,
      distinct_repetition_verdicts: new Set(reps.filter((r) => r.kind === 'cohere').map((r) => `${r.evidence}/${r.noise}/${r.wrong_province}`)).size,
    },
    latency_cost: {
      latency: describeLatency(attempts.filter((a) => a.ok && a.latency_ms !== null).map((a) => a.latency_ms!)),
      bound_units: attempts.reduce((s, a) => s + a.bound_units, 0),
    },
  };
}

export type ProspectiveOutcome = 'improvement_supported' | 'non_regression_only' | 'no_improvement_or_regression' | 'inconclusive';

const SUPPORTS: Record<ProspectiveOutcome, string> = {
  improvement_supported: 'On every feasible improvement case, C delivered more relevant evidence than D1 in every repetition, whichever way unknown judgements resolve, without more noise or wrong-province passages; no decision case regressed. Evidence delivery only: not answer quality, production latency or cost acceptability.',
  non_regression_only: 'No decision case regressed in any repetition, but the scope contained no feasible improvement case, so nothing here shows that C improves evidence delivery.',
  no_improvement_or_regression: 'A proven regression in evidence, noise or wrong-province delivery, or proven absence of any gain on every feasible improvement case.',
  inconclusive: 'The evidence cannot settle the question: incomplete repetitions, execution failures, results that depend on unknown judgements, or mixed repetitions.',
};

/**
 * Outcome precedence: a proven regression, or proven absence of gain on every
 * feasible improvement case, is negative; anything incomplete, failed in
 * execution or unresolved is inconclusive; a positive needs every feasible
 * improvement case improved and every other decision case non-regressed.
 */
function outcomeFor(s: { regressed: boolean; complete: boolean; executionClean: boolean; unresolved: boolean; feasible: CaseVerdict[]; others: CaseVerdict[] }): ProspectiveOutcome {
  if (s.regressed) return 'no_improvement_or_regression';
  if (s.complete && s.feasible.length > 0 && s.feasible.every((v) => v === 'not_improved')) return 'no_improvement_or_regression';
  if (!s.complete || !s.executionClean || s.unresolved) return 'inconclusive';
  const othersSafe = s.others.every((v) => v === 'non_regressed');
  if (s.feasible.length > 0) return othersSafe && s.feasible.every((v) => v === 'improved') ? 'improvement_supported' : 'inconclusive';
  return othersSafe ? 'non_regression_only' : 'inconclusive';
}

export function decideProspective(evaluations: CaseEvaluation[], scope: ScopeEntry[], run: { ledgerStopped: boolean }) {
  const decisionCases = scope.filter((s) => s.role !== 'diagnostic');
  const byCase = new Map(evaluations.map((e) => [e.case, e]));
  const completeness: string[] = run.ledgerStopped ? ['ledger stopped during the run'] : [];
  for (const s of decisionCases) {
    const e = byCase.get(s.caseId);
    if (!e) completeness.push(`${s.caseId}: not evaluated`);
    else if (!e.completeness.complete) completeness.push(`${s.caseId}: ${e.completeness.recorded} of ${e.completeness.planned} repetitions recorded, ${e.completeness.refused.length} refused before sending`);
  }
  const decided = decisionCases.map((s) => byCase.get(s.caseId)).filter((e): e is CaseEvaluation => Boolean(e));
  const execution = decided.flatMap((e) => e.execution.sent_failures.map((r) => `${e.case}: ${r}`));
  const verdicts = Object.fromEntries(decided.map((e) => [e.case, e.evidence.verdict]));
  const regressed = decided.filter((e) => e.evidence.verdict === 'regressed').map((e) => e.case);
  const feasible = decided.filter((e) => e.effective_role === 'improvement');
  const infeasible = decided.filter((e) => e.role === 'improvement' && e.effective_role !== 'improvement').map((e) => e.case);
  const unresolved = decided.filter((e) => e.evidence.verdict === 'unresolved').map((e) => e.case);
  const others = decided.filter((e) => e.effective_role !== 'improvement');

  const outcome = outcomeFor({
    regressed: regressed.length > 0, complete: completeness.length === 0, executionClean: execution.length === 0, unresolved: unresolved.length > 0,
    feasible: feasible.map((e) => e.evidence.verdict), others: others.map((e) => e.evidence.verdict),
  });

  return {
    protocol: 'prospective-v1 (PROPOSED; not approved; not active)',
    outcome,
    supports: SUPPORTS[outcome],
    categories: {
      completeness: { complete: completeness.length === 0, problems: completeness },
      execution: { clean: execution.length === 0, sent_failures: execution },
      evidence: { verdicts, regressed, feasible_improvement_cases: feasible.map((e) => e.case), infeasible_improvement_cases: infeasible, unresolved },
      stability: Object.fromEntries(decided.map((e) => [e.case, e.stability])),
      latency_cost: Object.fromEntries(decided.map((e) => [e.case, e.latency_cost])),
    },
    diagnostics: scope.filter((s) => s.role === 'diagnostic').map((s) => ({ case: s.caseId, why: s.why })),
    not_measured: ['answer quality (needs a separate generation evaluation)', 'production latency (local machine only)', 'Q2 conversational correctness'],
  };
}
