import { afterEach, describe, expect, it, vi } from 'vitest';
import { CASES } from '../src/cases';
import { definingHashes, loadVerifiedPool, pathIn, readJson, type Manifest } from '../src/io';
import { assemble, measure } from '../src/metrics';
import type { FrozenPool } from '../src/pools';
import { variantContext } from '../src/ranking';

// The harness must reproduce what was already measured by other means before
// its Cohere results can mean anything.

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
const manifest = () => readJson<Manifest>(pathIn('frozen/manifest.json'));
const measureVariant = (id: string, variant: 'D0' | 'D1') => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const c = CASES.find((x) => x.id === id)!;
  const pool = loadVerifiedPool<FrozenPool>(id, manifest());
  vi.useFakeTimers(); vi.setSystemTime(Date.parse(c.instantUtc));
  const ctx = variantContext(pool, variant);
  const m = measure(c, pool, ctx, assemble(ctx));
  vi.useRealTimers();
  return m;
};

describe('harness reproduces known results', () => {
  it('uses pools frozen against the current defining sources', () => {
    const drift = Object.entries(definingHashes()).filter(([f, h]) => manifest().defining_sources_sha256[f] !== h).map(([f]) => f);
    expect(drift).toEqual([]);
  });

  it.each(['S1-synthetic-western_cape', 'S2-synthetic-gauteng', 'S3-synthetic-kwazulu_natal'])('%s: D0 cuts the council article, D1 delivers it first', (id) => {
    expect(measureVariant(id, 'D0').must_keep_passage.council).toBe('not_in_request');
    const d1 = measureVariant(id, 'D1');
    expect(d1.must_keep_passage.council).toBe('passage');
    expect(d1.rendered.find((r) => r.state === 'passage')!.id).toBe('council');
  });

  it('R1: D1 still leaves the real sanitation target without a passage — the failure the benchmark exists to test', () => {
    expect(measureVariant('R1-q3r1-frozen', 'D1').required_improvement['198505ac']).toBe('without_passage');
  });

  it('R2a: D1 delivers both designated municipal stories; D0 delivered neither', () => {
    const keep = ['b73b80a2-52e0-4dc9-a482-a970ba1ab0be', 'a63e2634-55ec-455f-b8a1-0c424b88ef66'];
    const d0 = measureVariant('R2a-wc-snapshot-0730', 'D0');
    const d1 = measureVariant('R2a-wc-snapshot-0730', 'D1');
    for (const k of keep) expect(d0.must_keep_passage[k]).not.toBe('passage');
    for (const k of keep) expect(d1.must_keep_passage[k]).toBe('passage');
  });

  it('reports the known geographic mistake it cannot fix', () => {
    const m = measureVariant('R2c-wc-snapshot-1200', 'D0');
    const monuments = m.known_geo_mistakes.find((g) => g.id.startsWith('f4b4cad5'))!;
    expect(monuments.tier).toBe('local');
    expect(monuments.state, 'D0 gave the Eastern Cape heritage story a Western Cape passage').toBe('passage');
  });

  it('keeps questions without local-government intent identical under D0 and D1', () => {
    for (const id of ['H1-broad-western-cape', 'N1-no-province', 'J2-q1-with-distractors']) {
      expect(measureVariant(id, 'D1').rendered).toEqual(measureVariant(id, 'D0').rendered);
    }
  });
});
