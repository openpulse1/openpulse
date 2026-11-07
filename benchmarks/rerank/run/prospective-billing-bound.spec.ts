import { describe, expect, it, vi } from 'vitest';
import { boundSearchUnits, unitsToUsd } from '../src/billing';
import { SPEND } from '../src/config';
import { fileSha, pathIn, readJson, writeJson } from '../src/io';
import type { FrozenPool } from '../src/pools';
import { cohereDocuments } from '../src/ranking';
import { rerankQuery } from '../src/request';
import { prospectiveCase, readCapture } from '../src/prospective/cases';
import { prospectiveScope } from '../src/prospective/scope';

// Offline: the search-unit bound the prospective v1 new cases would add to the
// planned run, on the same documented-plus-assumed basis as out/billing-bound.json.
// Nothing is sent. Writes prospective-v1/billing-bound.json only.

const REPETITIONS = 5;

describe('billing bound for the revised paid-run scope', () => {
  it('adds the new decision cases to the original plan and stays inside the hard cap', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const pools = readJson<{ pools_sha256: Record<string, string> }>(pathIn('prospective-v1/pools/manifest.json')).pools_sha256;
    const capture = readCapture();
    const perCase = prospectiveScope().filter((s) => s.caseId.startsWith('P-')).map((s) => {
      const path = pathIn('prospective-v1/pools', `${s.caseId}.json`);
      expect(fileSha(path)).toBe(pools[s.caseId]);
      const c = prospectiveCase(s.caseId.split('-')[1]!, capture);
      const b = boundSearchUnits(rerankQuery(c.question), cohereDocuments(readJson<FrozenPool>(path)).texts);
      return { case: s.caseId, role: s.role, documents: readJson<FrozenPool>(path).candidates.length, bound_chunks: b.chunks, bound_units_per_attempt: b.units, bound_units_planned: b.units * REPETITIONS };
    });
    const original = readJson<{ planned_units_upper_bound: number; calibration_units_upper_bound: number }>(pathIn('out/billing-bound.json'));
    const added = perCase.reduce((a, x) => a + x.bound_units_planned, 0);
    const cumulative = original.calibration_units_upper_bound + original.planned_units_upper_bound + added;
    writeJson(pathIn('prospective-v1/billing-bound.json'), {
      generated_at_utc: new Date().toISOString(),
      basis: 'as out/billing-bound.json: documented chunk rules plus the unverified tokens <= UTF-8 bytes assumption; every attempt counted',
      repetitions: REPETITIONS, new_cases: perCase,
      already_reserved_calibration_units: original.calibration_units_upper_bound,
      original_protocol_run_units: original.planned_units_upper_bound,
      new_cases_units: added,
      cumulative_units_upper_bound: cumulative, cumulative_usd_upper_bound: unitsToUsd(cumulative),
      suggested_cap_units: Math.ceil((cumulative + 5) / 10) * 10,
      hard_cap_units: SPEND.hardMaxUnits,
      tax: 'excluded; not verified',
    });
    expect(cumulative).toBeLessThanOrEqual(SPEND.hardMaxUnits);
  });
});
