import { afterEach, describe, expect, it, vi } from 'vitest';
import { CASES, type Case, type Label } from '../src/cases';
import { decide, type CaseResult, type RunIntegrity } from '../src/decision';
import { loadVerifiedPool, pathIn, readJson, type Manifest } from '../src/io';
import { assemble, measure, type ItemState, type Measurement } from '../src/metrics';
import type { FrozenPool } from '../src/pools';
import { variantContext } from '../src/ranking';

// ORIGINAL PROTOCOL — misleading-pass reproductions with hand-built
// measurements. Each result set is scored under BOTH readings: the 2026-09-11
// logic as coded, and the six rules with documented repairs. Where they differ,
// the test says which defect the repair closes. No proposed criterion is
// applied: order instability and unlabelled passage changes are reported only.

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

type Passage = { id: string; label: Label | null };
const PREFER = 'prefer_C_pending_production_latency';
const REPS = 5;

function measurement(passages: Passage[], required: Record<string, ItemState>, keep: Record<string, ItemState>): Measurement {
  const counts = { passages: 0, unlabelled: 0, municipal_in_province: 0, municipal_other_province: 0, wrong_province_content: 0, geography_only: 0, headline_only: 0, q1_figures: 0, other: 0 } as Measurement['counts'];
  for (const p of passages) { counts.passages += 1; counts[p.label ?? 'unlabelled'] += 1; }
  return {
    prompt_estimated_tokens: 5_000,
    prompt_size_note: 'characters/4 estimate of the system prompt, not a billed or tokenizer count',
    rendered: passages.map((p) => ({ id: p.id, tier: 'local', geo_focus: 'primary', state: 'passage' as const, presence: 'passage' as const, passage_chars: 500, label: p.label, provenance: { title: p.id, source: 's', date: 'd', url: `u/${p.id}`, record_id: null } })),
    counts,
    designated: {},
    required_improvement: required,
    must_keep_passage: keep,
    known_geo_mistakes: [],
    label_coverage: { labelled: passages.filter((p) => p.label).length, pool: passages.length },
  };
}
const rebuild = (m: Measurement, extra: Passage[]) => measurement([...m.rendered.map((x) => ({ id: x.id, label: x.label })), ...extra], m.required_improvement, m.must_keep_passage);

/** A result for one case in which C does everything the rules ask. */
function clean(c: Case): CaseResult {
  const base: Passage[] = [{ id: `${c.id}-municipal`, label: 'municipal_in_province' }, ...c.mustKeepPassage.map((id) => ({ id, label: 'municipal_in_province' as Label }))];
  const keep = Object.fromEntries(c.mustKeepPassage.map((id) => [id, 'passage' as ItemState]));
  return {
    case: c.id,
    D1: measurement(base, Object.fromEntries(c.requiredImprovement.map((id) => [id, 'without_passage' as ItemState])), keep),
    C: measurement([...base, ...c.requiredImprovement.map((id) => ({ id, label: 'municipal_in_province' as Label }))], Object.fromEntries(c.requiredImprovement.map((id) => [id, 'passage' as ItemState])), keep),
    used: 'C', fallback_reason: null,
    attempts: Array.from({ length: REPS }, () => ({ ok: true, sent: true, bound_units: 2, latency_ms: 1_000, reason: null })),
    order_stability: { successful_attempts: REPS, distinct_orders: 1 },
  };
}

const run: RunIntegrity = { expectedCaseIds: CASES.map((c) => c.id), plannedRepetitions: REPS, ledgerStopped: false };
const allClean = () => CASES.map(clean);
const withCase = (id: string, change: (r: CaseResult) => void) => allClean().map((r) => {
  if (r.case === id) { change(r); }
  return r;
});

describe('original protocol: both readings', () => {
  it('positive control: a clean, complete run prefers C under both readings', () => {
    const d = decide(allClean(), run);
    expect(d.with_repairs.outcome).toBe(PREFER);
    expect(d.as_coded_2026_09_11.outcome).toBe(PREFER);
    expect(d.readings_differ).toBe(false);
  });

  it('repair: a missing pre-registered case is a missing C result (the 2026-09-11 code passed the subset)', () => {
    const d = decide(allClean().filter((r) => r.case !== 'R1-q3r1-frozen'), run);
    expect(d.as_coded_2026_09_11.outcome).toBe(PREFER);
    expect(d.with_repairs.outcome).toBe('inconclusive');
    expect(d.with_repairs.incomplete.join('\n')).toMatch(/R1-q3r1-frozen: no result/);
    expect(d.readings_differ).toBe(true);
  });

  it('repair: a stopped ledger is a missing C result', () => {
    expect(decide(allClean(), { ...run, ledgerStopped: true }).with_repairs.outcome).toBe('inconclusive');
  });

  it('repair: rule 6 sees a fallback after sending in a later repetition (the 2026-09-11 code did not)', () => {
    const d = decide(withCase('G1-gauteng-snapshot', (r) => {
      r.attempts = [r.attempts[0]!, ...Array.from({ length: REPS - 1 }, () => ({ ok: false, sent: true, bound_units: 2, latency_ms: 3_000, reason: 'timeout' }))];
      r.order_stability = { successful_attempts: 1, distinct_orders: 1 };
    }), run);
    expect(d.as_coded_2026_09_11.outcome).toBe(PREFER);
    expect(d.with_repairs.outcome).toBe('keep_D1');
    expect(d.with_repairs.failures.join('\n')).toMatch(/G1-gauteng-snapshot: rule 6, 4 unplanned fallback\(s\) after sending: timeout/);
  });

  it('text vs code: a case where every sent attempt fell back is a rule 6 failure; the 2026-09-11 code called it missing', () => {
    const d = decide(withCase('J1-q1-fixture', (r) => {
      r.attempts = Array.from({ length: REPS }, () => ({ ok: false, sent: true, bound_units: 2, latency_ms: null, reason: 'service_error' }));
      r.C = null; r.used = 'D1_fallback'; r.fallback_reason = 'service_error';
      r.order_stability = { successful_attempts: 0, distinct_orders: 0 };
    }), run);
    expect(d.as_coded_2026_09_11.outcome).toBe('inconclusive');
    expect(d.with_repairs.outcome).toBe('keep_D1');
    expect(d.readings_differ).toBe(true);
  });

  it('repair: an attempt refused before sending is a missing C result, not a rule 6 failure', () => {
    const d = decide(withCase('K2-q2-with_previous', (r) => {
      r.attempts = [...r.attempts.slice(0, REPS - 1), { ok: false, sent: false, bound_units: 2, latency_ms: null, reason: 'spend_cap' }];
    }), run);
    expect(d.with_repairs.outcome).toBe('inconclusive');
    expect(d.with_repairs.incomplete.join('\n')).toMatch(/K2-q2-with_previous: 1 attempt\(s\) refused before sending: spend_cap/);
  });

  it('repair: fewer repetitions than planned is a missing C result', () => {
    const d = decide(withCase('S1-synthetic-western_cape', (r) => { r.attempts = r.attempts.slice(0, 3); r.order_stability = { successful_attempts: 3, distinct_orders: 1 }; }), run);
    expect(d.with_repairs.outcome).toBe('inconclusive');
  });

  it('not a criterion: order instability is reported, and does not change the original outcome', () => {
    const d = decide(withCase('R2a-wc-snapshot-0730', (r) => { r.order_stability = { successful_attempts: REPS, distinct_orders: 2 }; }), run);
    expect(d.with_repairs.outcome).toBe(PREFER);
    expect(d.with_repairs.reported.join('\n')).toMatch(/R2a-wc-snapshot-0730: 5 successful repetitions returned 2 different orders/);
  });

  it('not a criterion: introduced or dropped unlabelled passages are reported, and do not change the original outcome', () => {
    const introduced = decide(withCase('R1-q3r1-frozen', (r) => { r.C = rebuild(r.C!, [{ id: 'factory-jobs', label: null }]); }), run);
    expect(introduced.with_repairs.outcome).toBe(PREFER);
    expect(introduced.with_repairs.reported.join('\n')).toMatch(/R1-q3r1-frozen: C introduced unlabelled passage\(s\): factory-jobs/);
    const dropped = decide(withCase('R1-q3r1-frozen', (r) => { r.D1 = rebuild(r.D1, [{ id: 'biosphere', label: null }]); }), run);
    expect(dropped.with_repairs.reported.join('\n')).toMatch(/R1-q3r1-frozen: C dropped unlabelled passage\(s\): biosphere/);
  });

  it('a labelled regression fails under both readings, whatever else is incomplete', () => {
    const d = decide(withCase('S1-synthetic-western_cape', (r) => { r.C!.must_keep_passage = { council: 'without_passage' }; }).filter((r) => r.case !== 'N1-no-province'), run);
    expect(d.with_repairs.outcome).toBe('keep_D1');
    expect(d.as_coded_2026_09_11.outcome).toBe('keep_D1');
  });
});

describe('original measurement reads only the pre-registered labels', () => {
  const manifest = () => readJson<Manifest>(pathIn('frozen/manifest.json'));
  const measured = (id: string) => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const c = CASES.find((x) => x.id === id)!;
    const pool = loadVerifiedPool<FrozenPool>(c.id, manifest());
    vi.useFakeTimers(); vi.setSystemTime(Date.parse(c.instantUtc));
    const ctx = variantContext(pool, 'D1');
    const m = measure(c, pool, ctx, assemble(ctx));
    vi.useRealTimers();
    return m;
  };

  it('counts G1 passages by its completed label file, not as unlabelled', () => {
    const m = measured('G1-gauteng-snapshot');
    expect(m.label_coverage).toEqual({ labelled: 57, pool: 57 });
    expect(m.counts.unlabelled).toBe(0);
    expect(m.counts.municipal_in_province).toBe(4);
  });

  it('ignores the unapproved extension v1 labels: R2a and H1 keep their five pre-registered labels, N1 none', () => {
    expect(measured('R2a-wc-snapshot-0730').label_coverage).toEqual({ labelled: 5, pool: 43 });
    expect(measured('H1-broad-western-cape').label_coverage).toEqual({ labelled: 5, pool: 43 });
    expect(measured('N1-no-province').label_coverage).toEqual({ labelled: 0, pool: 50 });
    expect(measured('R1-q3r1-frozen').label_coverage).toEqual({ labelled: 3, pool: 52 });
  });

  it('refuses when a designated label contradicts the label file', () => {
    const c = CASES.find((x) => x.id === 'R1-q3r1-frozen')!;
    const conflicting: Case = { ...c, designated: { ...c.designated, '198505ac': 'other' } };
    const pool = loadVerifiedPool<FrozenPool>(c.id, manifest());
    expect(() => measure(conflicting, pool, variantContext(pool, 'D1'), '')).toThrow(/LABEL_CONFLICT/);
  });
});
