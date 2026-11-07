import { afterEach, describe, expect, it, vi } from 'vitest';
import { CASES } from '../src/cases';
import { labelTemplate, retrieveAndFreeze } from '../src/pools';
import { D0_REF } from '../src/config';
import { definingHashes, exists, fileSha, pathIn, readJson, writeJson } from '../src/io';
import { REPO } from '../src/cases';
import { resolve } from 'node:path';

// STAGE R — candidate retrieval, D0 against D1. Offline and free: frozen
// corpora, the mocked database, deterministic keywords. Its output is the frozen
// candidate pool every ranking variant then receives unchanged.

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('stage R: retrieve and freeze', () => {
  it('freezes one identical candidate pool per case', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const poolHashes: Record<string, string> = {};
    const report: unknown[] = [];
    const labelWarnings: string[] = [];

    for (const c of CASES) {
      vi.useFakeTimers(); vi.setSystemTime(Date.parse(c.instantUtc));
      const pool = await retrieveAndFreeze(c);
      vi.useRealTimers();

      const poolPath = pathIn('frozen/pools', `${c.id}.json`);
      const sha = writeJson(poolPath, pool);
      poolHashes[c.id] = sha;

      const labelPath = pathIn('labels', `${c.id}.json`);
      if (!exists(labelPath)) {
        writeJson(labelPath, labelTemplate(c, pool, sha));
      } else if (readJson<{ frozen_pool_sha256: string }>(labelPath).frozen_pool_sha256 !== sha) {
        // Never overwrite labels. A changed pool invalidates them, loudly.
        labelWarnings.push(`${c.id}: labels were made against a different pool; relabel before any live run`);
      }

      report.push({
        case: c.id, kind: c.kind, instant_utc: c.instantUtc,
        d0: pool.retrieval.d0, d1: pool.retrieval.d1,
        union_size: pool.retrieval.union_size, only_d0: pool.retrieval.only_d0.length, only_d1: pool.retrieval.only_d1.length,
      });
      expect(pool.candidates.length).toBeGreaterThan(0);
      expect(pool.candidates.length).toBeLessThanOrEqual(100);
    }

    writeJson(pathIn('frozen/manifest.json'), {
      frozen_at_utc: new Date().toISOString(),
      d0_ref: D0_REF,
      keyword_mode: 'deterministic_fallback',
      defining_sources_sha256: definingHashes(),
      corpora_sha256: {
        'frozen/wc-2026-09-11.json': fileSha(pathIn('frozen/wc-2026-09-11.json')),
        'frozen/gauteng-2026-09-11.json': fileSha(pathIn('frozen/gauteng-2026-09-11.json')),
        '__tests__/fixtures/q3r1-candidates.json': fileSha(resolve(REPO, '__tests__/fixtures/q3r1-candidates.json')),
        '__tests__/fixtures/q1-articles.json': fileSha(resolve(REPO, '__tests__/fixtures/q1-articles.json')),
      },
      pools_sha256: poolHashes,
    });
    writeJson(pathIn('out/stage-retrieval.json'), { generated_at_utc: new Date().toISOString(), label_warnings: labelWarnings, cases: report });
  });
});
