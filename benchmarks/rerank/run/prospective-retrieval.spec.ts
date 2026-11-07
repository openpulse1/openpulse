import { afterEach, describe, expect, it, vi } from 'vitest';
import { tagProvinces } from '@/lib/geo/tagger';
import { retrieveAndFreeze } from '../src/pools';
import { definingHashes, fileSha, pathIn, readJson, writeJson, type Manifest } from '../src/io';
import { CORPUS_PATH, PROVINCE_NAMES, prospectiveCase, readCapture } from '../src/prospective/cases';

// PROSPECTIVE v1, stage R: freeze candidate pools from the read-only capture
// (SELECTION.md §3–4). Offline. Writes only under prospective-v1/; the original
// frozen/ directory and manifest are read, never written.

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('prospective v1: exclusions and frozen pools', () => {
  it('applies X1–X3 and freezes every remaining province at T', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const original = readJson<Manifest>(pathIn('frozen/manifest.json'));
    const defining = definingHashes();
    expect(defining, 'defining sources must match the original frozen pools').toEqual(original.defining_sources_sha256);

    const capture = readCapture();
    const record: Record<string, unknown> = {};
    const pools: Record<string, string> = {};
    for (const province of Object.keys(PROVINCE_NAMES)) {
      const c = prospectiveCase(province, capture);
      const side = capture.provinces[province]!;
      const exclusions: string[] = [];
      if (JSON.stringify(tagProvinces(c.question)) !== JSON.stringify([province])) exclusions.push('X1');
      if (side.rows.length < 5) exclusions.push('X2');
      if (side.saturated) exclusions.push('X3');
      if (exclusions.length > 0) { record[c.id] = { province, rows: side.rows.length, excluded: exclusions }; continue; }

      vi.useFakeTimers(); vi.setSystemTime(Date.parse(c.instantUtc));
      const pool = await retrieveAndFreeze(c);
      vi.useRealTimers();
      pools[c.id] = writeJson(pathIn('prospective-v1/pools', `${c.id}.json`), pool);
      record[c.id] = { province, rows: side.rows.length, excluded: [], pool_size: pool.candidates.length, d0: pool.retrieval.d0.pool_size, d1: pool.retrieval.d1.pool_size };
    }
    writeJson(pathIn('prospective-v1/pools/manifest.json'), {
      T_utc: capture.T_utc, corpus_sha256: fileSha(CORPUS_PATH), defining_sources_sha256: defining,
      d0_agent_context_verified_by: 'vitest.config.mts D0 hash check', pools_sha256: pools, exclusions_and_sizes: record,
    });
    expect(Object.keys(pools).length).toBeGreaterThan(0);
  });
});
