import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { captureBoundaryProblems, captureEligibleRows, captureGate, postgrestReadOnlyClient } from '../../../src/prospective/capture';

// PRODUCTION READ for the dateline new-data check — HTTP GET only, through
// postgrestReadOnlyClient, with the prospective capture's query shape and limits.
// Skipped unless RERANK_PRODUCTION_READ=1 AND RERANK_PRODUCTION_READ_SCOPE=articles:select.
// Not matched by the package's offline vitest include (*.spec.ts); run only through
// `npm run capture:dateline:live`. Refuses if any snapshot already exists here:
// exactly one capture, never repeated for a different sample (SELECTION.md §1).

const gate = captureGate(process.env);
const HERE = __dirname;

describe.skipIf(!gate.open)('dateline new-data capture: production read, select only, once', () => {
  it('reads once, checks its own boundaries, and writes the snapshot', async () => {
    expect(readdirSync(HERE).filter((f) => /^snapshot-.*\.json$/.test(f))).toEqual([]);
    const env = readFileSync(resolve(HERE, '../../../../../.env.local'), 'utf8');
    const value = (key: string) => {
      const line = env.split('\n').find((l) => l.startsWith(`${key}=`));
      if (!line) throw new Error(`CAPTURE_ENV_MISSING: ${key}`);
      return line.slice(key.length + 1).trim().replace(/^"|"$/g, '');
    };
    const client = postgrestReadOnlyClient(value('NEXT_PUBLIC_SUPABASE_URL'), value('SUPABASE_SERVICE_ROLE_KEY'), (url, init) => fetch(url, init));
    const now = Date.now();
    const out = resolve(HERE, `snapshot-${new Date(now).toISOString().replace(/[:.]/g, '')}.json`);
    expect(existsSync(out)).toBe(false);
    const capture = await captureEligibleRows(client, now);
    expect(captureBoundaryProblems(capture)).toEqual([]);
    writeFileSync(out, JSON.stringify(capture), { flag: 'wx' });
  }, 120_000);
});
