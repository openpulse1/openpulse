import { describe, expect, it, vi } from 'vitest';
import { CASES, type Case } from '../src/cases';
import { boundSearchUnits, SpendLedger, unitsToUsd } from '../src/billing';
import { DEADLINES } from '../src/config';
import { decide, type CaseResult } from '../src/decision';
import { definingHashes, fileSha, loadVerifiedPool, pathIn, readJson, writeJson, type Manifest } from '../src/io';
import { assertLabelsReady, labelHashes } from '../src/labels';
import { assemble, describeLatency, measure } from '../src/metrics';
import { cohereDocuments, contextForOutcome, variantContext } from '../src/ranking';
import { rerankOnce, type RerankOutcome } from '../src/rerank';
import { rerankQuery } from '../src/request';
import { prospectiveCase, readCapture } from '../src/prospective/cases';
import { assertProspectiveApproved, prospectiveScope } from '../src/prospective/scope';
import { assertAgreementInPlace, awsAvailabilityReader, liveTransport, readLiveGate, type RerankTransport } from '../src/transport';
import { liveRequested } from './live-flag';
import type { FrozenPool } from '../src/pools';

// STAGE K (live) — Cohere Rerank 3.5 over the SAME frozen pools. Skipped unless
// RERANK_LIVE=1. Even then it refuses to send anything unless: the gate flags
// are set, the Marketplace agreement already exists, the frozen pools and
// defining sources are unchanged, labels are complete, and the spend ledger has
// room. RERANK_CALIBRATION_ONLY=1 sends exactly one request, for reconciling the
// billing bound against the actual charge before the full run.


type Pool = FrozenPool;
type Deps = { transport: RerankTransport; ledger: SpendLedger; repetitions: number };

function fallbackReason(outcomes: RerankOutcome[]): string | null {
  if (outcomes.some((o) => o.ok)) return null;
  const failed = outcomes.find((o): o is Extract<RerankOutcome, { ok: false }> => !o.ok);
  return failed ? failed.reason : 'no_attempt';
}

/** One case: rerank N times against the same frozen pool, then measure D1 and
 *  C (or the D1 fallback) on the same assembly path. */
async function runCase(c: Case, pool: Pool, deps: Deps): Promise<CaseResult & Record<string, unknown>> {
  const docs = cohereDocuments(pool);
  const query = rerankQuery(c.question, c.rerankQuery === 'with_previous' ? c.previousUserQuestion : undefined);
  const bound = boundSearchUnits(query, docs.texts);
  const outcomes: RerankOutcome[] = [];
  for (let rep = 1; rep <= deps.repetitions && !deps.ledger.snapshot.stopped; rep += 1) {
    outcomes.push(await rerankOnce({ transport: deps.transport, ledger: deps.ledger, caseId: c.id, repetition: rep, query, documents: docs.texts, deadlineMs: DEADLINES.localCallMs }));
  }
  const firstOk = outcomes.find((o): o is Extract<RerankOutcome, { ok: true }> => o.ok);

  vi.useFakeTimers(); vi.setSystemTime(Date.parse(c.instantUtc));
  const d1Context = variantContext(pool, 'D1');
  const d1 = measure(c, pool, d1Context, assemble(d1Context));
  const chosen = contextForOutcome(pool, firstOk ?? { ok: false });
  const cMeasure = chosen.used === 'C' ? measure(c, pool, chosen.context, assemble(chosen.context)) : null;
  vi.useRealTimers();

  const okOrders = outcomes.filter((o): o is Extract<RerankOutcome, { ok: true }> => o.ok).map((o) => o.order.join(','));
  return {
    case: c.id, D1: d1, C: cMeasure, used: chosen.used, fallback_reason: fallbackReason(outcomes),
    attempts: outcomes.map((o) => ({ ok: o.ok, sent: o.sent, bound_units: o.boundUnits, latency_ms: o.latencyMs, reason: o.ok ? null : o.reason })),
    order_stability: { successful_attempts: okOrders.length, distinct_orders: new Set(okOrders).size },
    // Output only: the full order and scores from the first successful attempt,
    // so a selection can be traced to Cohere's ranking rather than inferred from
    // the eight rendered lines. The calibration artifact did not keep these.
    cohere_order: firstOk ? firstOk.order.map((i) => ({ id: pool.candidates[i]!.id, score: firstOk.scores[i]! })) : null,
    // Output only: every repetition's order as candidate indices (null where it
    // fell back or was refused), so evidence can be re-measured per repetition
    // offline. The original decision does not read it.
    repetition_orders: outcomes.map((o) => (o.ok ? o.order : null)),
    billing_bound: { per_attempt_units: bound.units, chunks: bound.chunks, usd_per_attempt: unitsToUsd(bound.units) },
    headline_only_documents: docs.headlineOnly.filter(Boolean).length,
    latency: describeLatency(outcomes.filter((o) => o.ok && o.latencyMs !== null).map((o) => o.latencyMs as number)),
  };
}

/** Prospective v1 new cases, each from its hash-verified pool. Called only after approval is asserted. */
async function runProspectiveCases(deps: Deps): Promise<Array<Record<string, unknown>>> {
  const pools = readJson<{ pools_sha256: Record<string, string> }>(pathIn('prospective-v1/pools/manifest.json')).pools_sha256;
  const out: Array<Record<string, unknown>> = [];
  for (const entry of prospectiveScope().filter((x) => x.caseId.startsWith('P-'))) {
    if (deps.ledger.snapshot.stopped) break;
    const poolPath = pathIn('prospective-v1/pools', `${entry.caseId}.json`);
    if (fileSha(poolPath) !== pools[entry.caseId]) throw new Error(`POOL_HASH_MISMATCH: ${entry.caseId}`);
    out.push(await runCase(prospectiveCase(entry.caseId.split('-')[1]!, readCapture()), readJson<FrozenPool>(poolPath), deps));
  }
  return out;
}

/** Everything that must hold before a single paid request is possible. */
async function openLiveRun(): Promise<{ manifest: Manifest; deps: Omit<Deps, 'repetitions'> }> {
  const gate = readLiveGate();
  const manifest = readJson<Manifest>(pathIn('frozen/manifest.json'));
  const drift = Object.entries(definingHashes()).filter(([f, h]) => manifest.defining_sources_sha256[f] !== h);
  if (drift.length > 0) throw new Error(`DEFINING_SOURCES_CHANGED: ${drift.map(([f]) => f).join(', ')}`);
  assertLabelsReady(manifest.pools_sha256);
  const availability = await assertAgreementInPlace(awsAvailabilityReader());
  return { manifest, deps: { transport: liveTransport(gate, availability), ledger: new SpendLedger(pathIn('out/ledger.json'), gate.capUnits) } };
}

describe.skipIf(!liveRequested())('stage K: Cohere over frozen pools (LIVE, PAID)', () => {
  it('reranks within the spend cap, or refuses', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    // Prospective v1 cases run only with an explicit approval record; the flag alone refuses,
    // before any AWS contact.
    const includeProspective = process.env.RERANK_INCLUDE_PROSPECTIVE === '1';
    if (includeProspective) assertProspectiveApproved();
    const { manifest, deps } = await openLiveRun();
    const calibration = process.env.RERANK_CALIBRATION_ONLY === '1';
    // Original label files are hashed before the first request and again after the last; the gate has
    // already refused any that differ from the hashes recorded before the run.
    const labelsBefore = labelHashes();
    const cases = calibration ? CASES.filter((c) => c.id === 'R1-q3r1-frozen') : CASES;
    const results: Array<CaseResult & Record<string, unknown>> = [];
    for (const c of cases) {
      if (deps.ledger.snapshot.stopped) break;
      results.push(await runCase(c, loadVerifiedPool<FrozenPool>(c.id, manifest), { ...deps, repetitions: calibration ? 1 : 5 }));
    }
    const prospectiveResults = includeProspective && !calibration ? await runProspectiveCases({ ...deps, repetitions: 5 }) : [];

    const spent = deps.ledger.snapshot;
    const labelsAfter = labelHashes();
    writeJson(pathIn(calibration ? 'out/calibration.json' : 'out/stage-ranking-live.json'), {
      generated_at_utc: new Date().toISOString(),
      mode: calibration ? 'calibration_single_request' : 'full',
      labels: { original_before_first_request: labelsBefore, unchanged_after_last_request: JSON.stringify(labelsBefore) === JSON.stringify(labelsAfter) },
      production_p95_budget: { ms: DEADLINES.productionP95BudgetMs, status: DEADLINES.productionBudgetStatus },
      billing: {
        reserved_units_upper_bound: spent.reserved_units, cap_units: spent.cap_units, usd_upper_bound: unitsToUsd(spent.reserved_units),
        basis: 'documented chunk rules + assumed tokens <= UTF-8 bytes; every attempt counted; retries disabled',
        credits: 'user confirms eligible AWS credits; track gross usage independently of credit offsets and reconcile billing',
        tax: 'excluded; not verified',
        reconciliation: 'compare against the AWS Billing console (Marketplace / Bedrock line items) after it updates; do not use the Cost Explorer API, which is itself charged per request',
      },
      stopped: spent.stopped, stop_reason: spent.stop_reason,
      results,
      decision: calibration ? 'not evaluated in calibration mode' : decide(results, {
        expectedCaseIds: CASES.map((c) => c.id), plannedRepetitions: 5, ledgerStopped: spent.stopped,
      }),
      prospective_v1: includeProspective
        ? { status: 'approved record present; evaluate offline with evaluate:prospective', results: prospectiveResults }
        : 'not run: proposed protocol, no approval record',
    });
    expect(spent.reserved_units).toBeLessThanOrEqual(spent.cap_units);
  });
});
