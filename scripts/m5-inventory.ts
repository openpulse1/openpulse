import { readFileSync, renameSync, writeFileSync, existsSync } from 'node:fs';
import { loadPublishedRegistry } from '../azure/scheduler/src/discovery/worker';
import { addCount, batch, charge, groupBytes, reviewCap, type Counts, hash, heldBytes, reasons, version, type Anchor, type Source } from '../lib/entities/m5-backfill';
import type { Db } from './m4-founder';

// Read the same projections before or after M5 installation. No DDL is sent.
const migration = readFileSync(new URL('../supabase/migrations/20261216190000_m5_backfill.sql', import.meta.url), 'utf8');
function projection(start: string, end: string) {
  const parts = migration.split(start);
  const sql = parts[1]?.split(end);
  if (parts.length !== 2 || !sql || sql.length < 2 || !sql[0].trim().startsWith('select') || sql[0].includes(';'))
    throw Error('PROJECTION_DRIFT');
  return sql[0];
}
const sources = projection('view entity_publication_internal.m5_sources as', ';');
const context = projection('function public.m5_context() returns jsonb\nlanguage sql stable security definer set search_path=\'\' as $$', '$$;');
const reason = projection('function entity_publication_internal.m5_reason(body text) returns text\nlanguage sql immutable set search_path=\'\' as $$', '$$;');

export type Draw = { n: number; seed: string };
export function drawKeys(keys: string[], draw?: Draw) {
  if (!draw) return keys;
  if (!Number.isSafeInteger(draw.n) || draw.n < 1 || draw.n > keys.length || !/^[a-f0-9]{64}$/u.test(draw.seed))
    throw Error('INVALID_DRAW');
  return keys.map(key => ({ key, rank: hash(draw.seed + ':' + key) }))
    .sort((a, b) => a.rank < b.rank ? -1 : 1).slice(0, draw.n).map(row => row.key).sort();
}

export function inventoryExit(report: { projectedDays: number; links: Counts; projectedGroups: number }) {
  return report.projectedDays > 21 ||
    Object.values(report.links).reduce((sum, n) => sum + n, 0) < 385 ? 2 : 0;
}

export type Ranking = [string, number][];
export function rankGroups(counts: Counts, existing: string[] = [], open = 0): Ranking {
  const known = new Set(existing);
  return Object.entries(counts).filter(([key]) => !known.has(key))
    .sort(([a, x], [b, y]) => y - x || (a < b ? -1 : a > b ? 1 : 0))
    .slice(0, Math.max(0, reviewCap - open));
}

export function inventory(db: Pick<Db, 'exportJson'>, checkpoint?: string, draw?: Draw,
  onFullInventory?: (counts: Counts) => void) {
  const deadline = draw ? Date.now() + 300000 : Infinity;
  const read = (body: string) => db.exportJson("set local statement_timeout='60s'; set local lock_timeout='3s'; " + body);
  // A compact in-memory roster avoids OFFSET and repeated corpus text scans.
  const header = () => read(`with src as (${sources}), ctx as (${context})
    select jsonb_build_object('context',(select * from ctx),'inactive',
      coalesce((select jsonb_agg(id order by id) from public.entities where type='person' and not active),'[]'),'anchorBytes',
      (select octet_length(((select * from ctx)->'anchors')::text)),
      'keys',coalesce(jsonb_agg(pointer order by pointer),'[]'),
      'stamp',encode(sha256(convert_to(string_agg(day::text||':'||stamp::text,',' order by pointer),'UTF8')),'hex')) from src`) as {
        context: { published: unknown; anchors: Anchor[] }; inactive: string[]; keys: string[]; stamp: string; anchorBytes: number };
  const initial = header();
  const { registry } = loadPublishedRegistry(initial.context.published);
  const keys = drawKeys(initial.keys, draw);
  const fixed = 98304 + initial.anchorBytes * 2 + 420 * 1792 +
    initial.keys.reduce((sum, key) => sum + (key.startsWith('articles/') ? 32 : 160), 0);
  const pin = hash(JSON.stringify([version, migration, draw, initial]));
  const state = { pin, scanned: 0, held: Object.fromEntries(reasons.map(r => [r, 0])),
    links: {} as Counts, ignored: {} as Counts, choices: {} as Counts, groupedReview: {} as Counts,
    seen: {} as Counts, histogram: {} as Record<number, number>, bytes: 0 };
  if (checkpoint && existsSync(checkpoint)) {
    const { data, checksum } = JSON.parse(readFileSync(checkpoint, 'utf8'));
    if (data.pin !== pin || checksum !== hash(JSON.stringify(data))) throw Error('STALE_CHECKPOINT');
    Object.assign(state, data);
  }
  while (state.scanned < keys.length) {
    if (Date.now() >= deadline) throw Error('INVENTORY_TIMEOUT');
    const slice = keys.slice(state.scanned, state.scanned + 128);
    const ids = slice.filter(k => k.startsWith('articles/')).map(k => k.slice(9));
    const docs = slice.filter(k => k.startsWith('official_document_versions/'));
    if (ids.some(id => !/^[a-f0-9-]{36}$/u.test(id)) ||
        docs.some(k => !/^official_document_versions\/[a-f0-9]{64}:\d+$/u.test(k))) throw Error('SOURCE_KEY');
    const projectionSql = sources.replace("where platform='rss'", `where id=any('{${ids.join(',')}}'::uuid[]) and platform='rss'`)
      .replace('where collected_at', `where ${docs.length > 0} and collected_at`);
    const rows = read(`with src as (${projectionSql}), page as materialized (
      select pointer,day,body,(${reason}) as hold from src
      where article is not null or pointer=any('{${docs.join(',')}}'::text[]))
      select jsonb_agg(jsonb_build_object('key',pointer,'day',day,'hold',hold,
        'text',case when hold is null then body end) order by pointer) from page`) as Source[];
    if (rows?.length !== slice.length || rows.some((row, i) => row.key !== slice[i])) throw Error('INVENTORY_DRIFT');
    const records = batch(rows, registry, initial.context.anchors, '', Number.MAX_SAFE_INTEGER, true, [], 0, initial.inactive).records;
    for (const row of records) {
      let count = 0;
      for (const span of row.spans) {
        if (span.target) {
          count++;
          addCount(state.links, span.reason);
        } else if (span.group) {
          addCount(state.choices, span.reason);
          if (!state.seen[span.group]) {
            addCount(state.groupedReview, span.reason);
          }
          addCount(state.seen, span.group);
        }
      }
      for (const [code, n] of Object.entries(row.ignored ?? {})) addCount(state.ignored, code, n);
      if (row.hold) state.held[row.hold]++;
      state.histogram[count] = (state.histogram[count] ?? 0) + 1;
      state.bytes += row.hold ? heldBytes : charge(count);
      state.scanned++;
    }
    if (checkpoint) {
      const tmp = checkpoint + '.next';
      writeFileSync(tmp, JSON.stringify({ data: state, checksum: hash(JSON.stringify(state)) }), { mode: 0o600 });
      renameSync(tmp, checkpoint);
    }
  }
  if (hash(JSON.stringify([version, migration, draw, header()])) !== pin) throw Error('INVENTORY_DRIFT');
  const { scanned, held, histogram, bytes } = state;
  function percentile(p: number) {
    let left = Math.ceil(scanned * p);
    for (const key of Object.keys(histogram).map(Number).sort((a, b) => a - b)) {
      left -= histogram[key];
      if (left <= 0) return key;
    }
    return 0;
  }
  if (Date.now() > deadline) throw Error('INVENTORY_TIMEOUT');
  const scale = scanned ? initial.keys.length / scanned : 1;
  const projectedGroups = Math.ceil(Object.keys(state.seen).length * scale);
  const projectedCharge = fixed + Math.ceil(bytes * scale) + (groupBytes + 128) * Math.min(projectedGroups, reviewCap);
  if (!draw) onFullInventory?.(state.seen);
  const warnings = projectedGroups > reviewCap ? { groupsOverCap: projectedGroups - reviewCap } : {};
  return { warnings, scanned, held, links: state.links, groupedReview: state.groupedReview, choices: state.choices,
    ignored: state.ignored, projectedGroups, nonemptyShare: scanned ? 1 - (histogram[0] ?? 0) / scanned : 0,
    spansPerRecord: { p50: percentile(.5), p95: percentile(.95), max: percentile(1) },
    projectedCharge, projectedDays: Math.ceil(projectedCharge / 6291456) };
}
