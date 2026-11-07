import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { classifyGeoFocus } from '@/lib/ai/agent-context';
import { fileSha, loadVerifiedPool, pathIn, readJson, writeJson, type Manifest } from '../../../src/io';
import type { FrozenPool } from '../../../src/pools';
import type { Capture } from '../../../src/prospective/cases';
import { readCapture } from '../../../src/prospective/cases';
import { loadAuditedPool, PROSPECTIVE_POOLS } from '../../../src/experiments/audited-pools';
import { leadParts } from '../../../src/experiments/dateline-lead-v1';

// NEW-DATA SCREEN (SELECTION.md §2–3). Mechanical only: it builds each row's
// classifier body and tests two text patterns. It never runs a classifier, never
// consults the gazetteer and never evaluates a dateline anchor, so the judged set
// is fixed without seeing any before/after classification.

type Row = Parameters<typeof classifyGeoFocus>[0] & { id: string; source_name?: string | null };
const DIR = 'experiments/dateline-lead-v1/new-data';
const BYLINE_TIMESTAMP = /\b\d{1,2}\/\d{1,2}\/\d{4} [-–—] \d{1,2}:\d{2}/;
const DATELINE_SHAPE = /(?<![A-Za-z0-9'’-])([A-Z][A-Z'’-]*(?: [A-Z][A-Z'’-]*)*) [-–—] [A-Z0-9"“‘']/g;
const MAX_JUDGED = 120;
const PROVINCES = new Set(['eastern_cape', 'free_state', 'gauteng', 'kwazulu_natal', 'limpopo', 'mpumalanga', 'northern_cape', 'north_west', 'western_cape']);

function earlierIds(): Set<string> {
  const ids = new Set<string>();
  for (const file of ['frozen/wc-2026-09-11.json', 'frozen/gauteng-2026-09-11.json']) for (const r of readJson<{ rows: Array<{ id: string }> }>(pathIn(file)).rows) ids.add(r.id);
  const manifest = readJson<Manifest>(pathIn('frozen/manifest.json'));
  for (const id of Object.keys(manifest.pools_sha256)) for (const x of loadVerifiedPool<FrozenPool>(id, manifest).candidates) ids.add(x.id);
  for (const id of PROSPECTIVE_POOLS) for (const x of loadAuditedPool(id).pool.candidates) ids.add(x.id);
  for (const side of Object.values(readCapture().provinces)) for (const r of side.rows) ids.add(r.id);
  return ids;
}

export function readSnapshot(): Capture {
  const manifest = readJson<{ snapshot_file: string; snapshot_sha256: string }>(pathIn(DIR, 'manifest.json'));
  if (fileSha(pathIn(DIR, manifest.snapshot_file)) !== manifest.snapshot_sha256) throw new Error('SNAPSHOT_CHANGED');
  return readJson<Capture>(pathIn(DIR, manifest.snapshot_file));
}

describe('new-data screen (mechanical; no classifier)', () => {
  it('fixes the judged set from text patterns alone and records it', () => {
    const snapshot = readSnapshot();
    const earlier = earlierIds();
    const rows = new Map<string, Row>();
    for (const side of Object.values(snapshot.provinces)) for (const r of side.rows) rows.set(r.id, r as unknown as Row);
    const fresh = [...rows.values()].filter((r) => !earlier.has(r.id)).sort((a, b) => a.id.localeCompare(b.id));
    const screened = fresh.map((r) => {
      const { body } = leadParts(r);
      return { row: r, byline: BYLINE_TIMESTAMP.test(body), shape: [...body.matchAll(DATELINE_SHAPE)].some((m) => m[1]!.replace(/[^A-Z]/g, '').length >= 3) };
    }).filter((s) => s.byline || s.shape);
    const withShape = screened.filter((s) => s.shape);
    const bylineOnly = screened.filter((s) => !s.shape);
    const judged = [...withShape, ...bylineOnly].slice(0, MAX_JUDGED);
    const record = {
      status: 'MECHANICAL SCREEN per SELECTION.md §2–3; no classifier, gazetteer or anchor test was run',
      snapshot_rows: rows.size, earlier_ids: earlier.size, new_rows: fresh.length,
      qualifying: { byline_timestamp: screened.filter((s) => s.byline).length, dateline_shape: withShape.length, either: screened.length }, cap: MAX_JUDGED,
      articles: judged.map(({ row, byline, shape }) => ({
        article_id: row.id, title: row.title, source: row.source_name ?? null, byline_timestamp: byline, dateline_shape: shape,
        pairs: (Array.isArray(row.province_tags) ? row.province_tags as string[] : []).filter((p) => PROVINCES.has(p)).sort(),
      })),
    };
    expect(judged.length).toBeLessThanOrEqual(MAX_JUDGED);
    // Written once, before judging, then frozen (read-only and hashed in manifest.json): later runs verify it, never rewrite it.
    const path = pathIn(DIR, 'judged-set.json');
    if (existsSync(path)) expect(readJson(path)).toEqual(record);
    else writeJson(path, record);
  });
});
