import { describe, expect, it, vi } from 'vitest';
import { CASES } from '../src/cases';
import type { FrozenPool } from '../src/pools';
import { variantContext } from '../src/ranking';
import { assemble, measure } from '../src/metrics';
import { definingHashes, loadVerifiedPool, pathIn, readJson, writeJson, type Manifest } from '../src/io';

// STAGE K (deterministic) — D0 and D1 ranking over the frozen pools. Offline
// and free. The live stage adds C over the same pools and compares against
// these results.

describe('stage K: deterministic ranking over frozen pools', () => {
  it('ranks every frozen pool with D0 and D1', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const manifest = readJson<Manifest>(pathIn('frozen/manifest.json'));
    const drift = Object.entries(definingHashes()).filter(([f, h]) => manifest.defining_sources_sha256[f] !== h).map(([f]) => f);
    expect(drift, 'defining sources changed since the pools were frozen; re-run stage R').toEqual([]);

    const results = CASES.map((c) => {
      const pool = loadVerifiedPool<FrozenPool>(c.id, manifest);
      const run = (variant: 'D0' | 'D1') => {
        vi.useFakeTimers(); vi.setSystemTime(Date.parse(c.instantUtc));
        const context = variantContext(pool, variant);
        const prompt = assemble(context);
        vi.useRealTimers();
        return measure(c, pool, context, prompt);
      };
      return { case: c.id, description: c.description, pool_size: pool.candidates.length, D0: run('D0'), D1: run('D1') };
    });
    writeJson(pathIn('out/stage-ranking-deterministic.json'), { generated_at_utc: new Date().toISOString(), results });
    expect(results).toHaveLength(CASES.length);
  });
});
