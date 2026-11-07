import { describe, expect, it } from 'vitest';
import * as D1 from '@/lib/ai/agent-context';
import { findLeadingDateline } from '@/lib/geo/dateline';
import { loadVerifiedPool, pathIn, readJson, type Manifest } from '../../src/io';
import type { FrozenPool } from '../../src/pools';
import { readCapture } from '../../src/prospective/cases';
import { loadAuditedPool, PROSPECTIVE_POOLS } from '../../src/experiments/audited-pools';
import { datelineLeadFocus, findDatelines, leadParts } from '../../src/experiments/dateline-lead-v1';

// PORT CHECK. The application correction (lib/geo/dateline.ts, used by
// classifyGeoFocus) must behave exactly as the reviewed benchmark variant on every
// stored row this benchmark holds: the same recognised dateline and the same
// classification for every province. A divergence means the port is not the
// reviewed change. It passes only once the application carries the correction.

type Row = Parameters<typeof D1.classifyGeoFocus>[0] & { id: string };
const PROVINCES = ['eastern_cape', 'free_state', 'gauteng', 'kwazulu_natal', 'limpopo', 'mpumalanga', 'northern_cape', 'north_west', 'western_cape'];

function everyStoredRow(): Row[] {
  const rows = new Map<string, Row>();
  for (const file of ['frozen/wc-2026-09-11.json', 'frozen/gauteng-2026-09-11.json']) for (const r of readJson<{ rows: Row[] }>(pathIn(file)).rows) rows.set(r.id, r);
  const manifest = readJson<Manifest>(pathIn('frozen/manifest.json'));
  for (const id of Object.keys(manifest.pools_sha256)) for (const x of loadVerifiedPool<FrozenPool>(id, manifest).candidates) rows.set(x.id, x.row as Row);
  for (const id of PROSPECTIVE_POOLS) for (const x of loadAuditedPool(id).pool.candidates) rows.set(x.id, x.row as Row);
  for (const side of Object.values(readCapture().provinces)) for (const r of side.rows) if (!rows.has(r.id)) rows.set(r.id, r as unknown as Row);
  const snapshot = readJson<{ snapshot_file: string }>(pathIn('experiments/dateline-lead-v1/new-data/manifest.json')).snapshot_file;
  for (const side of Object.values(readJson<{ provinces: Record<string, { rows: Row[] }> }>(pathIn('experiments/dateline-lead-v1/new-data', snapshot)).provinces)) {
    for (const r of side.rows) if (!rows.has(r.id)) rows.set(r.id, r);
  }
  return [...rows.values()];
}

/** Every way one row's application behaviour differs from the reviewed variant. */
function divergences(row: Row): string[] {
  const { body } = leadParts(row);
  const variant = findDatelines(body).recognised;
  const expected = variant ? { place: variant.place, start: variant.start, end: variant.end } : null;
  const out = JSON.stringify(findLeadingDateline(body)) === JSON.stringify(expected) ? [] : [`${row.id} dateline`];
  for (const queried of [[], ...PROVINCES.map((p) => [p])]) {
    if (D1.classifyGeoFocus(row, queried) !== datelineLeadFocus(row, queried).focus) out.push(`${row.id} ${queried.join(',')}`);
  }
  return out;
}

describe('the application correction is the reviewed variant', () => {
  it('recognises the same dateline and gives the same classification on every stored row and province', () => {
    const rows = everyStoredRow();
    expect(rows.flatMap(divergences)).toEqual([]);
    expect(rows.length).toBeGreaterThanOrEqual(383);
    expect(rows.filter((row) => findLeadingDateline(leadParts(row).body)).length).toBeGreaterThan(0);
  });
});
