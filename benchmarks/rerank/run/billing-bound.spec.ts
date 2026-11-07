import { describe, expect, it, vi } from 'vitest';
import { CASES } from '../src/cases';
import { boundSearchUnits, unitsToUsd } from '../src/billing';
import { PRICING, SPEND, TOKEN_BOUND_ASSUMPTION } from '../src/config';
import { loadVerifiedPool, pathIn, readJson, writeJson, type Manifest } from '../src/io';
import type { FrozenPool } from '../src/pools';
import { cohereDocuments } from '../src/ranking';
import { rerankQuery } from '../src/request';

// Offline: the conservative search-unit bound for the planned run, computed from
// the exact request each frozen pool would produce. Nothing is sent.

const REPETITIONS = 5;
const CALIBRATION_ATTEMPTS = 1;

describe('billing bound for the planned run', () => {
  it('stays inside the hard cap', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const manifest = readJson<Manifest>(pathIn('frozen/manifest.json'));
    const perCase = CASES.map((c) => {
      const pool = loadVerifiedPool<FrozenPool>(c.id, manifest);
      const docs = cohereDocuments(pool);
      const query = rerankQuery(c.question, c.rerankQuery === 'with_previous' ? c.previousUserQuestion : undefined);
      const b = boundSearchUnits(query, docs.texts);
      const bytes = docs.texts.map((t) => Buffer.byteLength(t, 'utf8'));
      return {
        case: c.id, documents: docs.texts.length, query_bytes: Buffer.byteLength(query, 'utf8'),
        document_bytes_max: Math.max(...bytes), document_bytes_total: bytes.reduce((a, x) => a + x, 0),
        bound_chunks: b.chunks, bound_units_per_attempt: b.units, bound_units_planned: b.units * REPETITIONS,
      };
    });
    const planned = perCase.reduce((a, x) => a + x.bound_units_planned, 0);
    const calibration = perCase.find((x) => x.case === 'R1-q3r1-frozen')!.bound_units_per_attempt * CALIBRATION_ATTEMPTS;
    const total = planned + calibration;
    writeJson(pathIn('out/billing-bound.json'), {
      generated_at_utc: new Date().toISOString(),
      basis: {
        documented: `$${PRICING.usdPerSearchUnit} per search unit; <= ${PRICING.chunksPerSearchUnit} chunks per unit; <= ${PRICING.tokensPerChunk} tokens per chunk including the query`,
        assumed: `tokens <= UTF-8 bytes x ${TOKEN_BOUND_ASSUMPTION.tokensPerUtf8Byte}, plus ${TOKEN_BOUND_ASSUMPTION.specialTokensPerChunk} special tokens per chunk (not documented)`,
        attempts: 'every attempt counted, including failures and timeouts; SDK retries disabled; no pagination followed',
      },
      repetitions: REPETITIONS, per_case: perCase,
      planned_units_upper_bound: planned, calibration_units_upper_bound: calibration,
      total_units_upper_bound: total, total_usd_upper_bound: unitsToUsd(total),
      hard_cap_units: SPEND.hardMaxUnits, hard_cap_usd: unitsToUsd(SPEND.hardMaxUnits),
      credits: 'user confirms eligible AWS credits; track gross usage independently of credit offsets and reconcile billing',
      tax: 'excluded; not verified',
    });
    expect(total).toBeLessThanOrEqual(SPEND.hardMaxUnits);
  });
});
