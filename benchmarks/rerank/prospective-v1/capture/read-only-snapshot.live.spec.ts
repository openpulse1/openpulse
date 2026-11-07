import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { captureBoundaryProblems, captureEligibleRows, captureGate, postgrestReadOnlyClient } from '../../src/prospective/capture';

// PRODUCTION READ — HTTP GET only, through postgrestReadOnlyClient. Skipped unless RERANK_PRODUCTION_READ=1 AND
// RERANK_PRODUCTION_READ_SCOPE=articles:select. Not matched by the package's
// vitest include patterns, so `validate`, `exploratory` and the stage scripts
// never load it. Run only through `npm run capture:prospective:live`, which uses
// prospective-v1/capture/vitest.capture.mts. It writes a NEW corpus file named
// by its instant and refuses if that file exists; it never touches the frozen
// corpus captured 2026-09-12 (see executed/ for the script that produced it).

const gate = captureGate(process.env);

describe.skipIf(!gate.open)('prospective capture: production read, select only', () => {
  it('reads once, checks its own boundaries, and writes a new corpus file', async () => {
    const env = readFileSync(resolve(__dirname, '../../../../.env.local'), 'utf8');
    const value = (key: string) => {
      const line = env.split('\n').find((l) => l.startsWith(`${key}=`));
      if (!line) throw new Error(`CAPTURE_ENV_MISSING: ${key}`);
      return line.slice(key.length + 1).trim().replace(/^"|"$/g, '');
    };
    const client = postgrestReadOnlyClient(value('NEXT_PUBLIC_SUPABASE_URL'), value('SUPABASE_SERVICE_ROLE_KEY'), (url, init) => fetch(url, init));
    const now = Date.now();
    const out = resolve(__dirname, `../corpora/eligible-rows-${new Date(now).toISOString().replace(/[:.]/g, '')}.json`);
    expect(existsSync(out)).toBe(false);
    const capture = await captureEligibleRows(client, now);
    expect(captureBoundaryProblems(capture)).toEqual([]);
    writeFileSync(out, JSON.stringify(capture));
  }, 120_000);
});
