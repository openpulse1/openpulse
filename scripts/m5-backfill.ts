import { closeSync, openSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { loadPublishedRegistry } from '../azure/scheduler/src/discovery/worker';
import { batch, hash, precision, sample, version, type Anchor, type Link, type Source } from '../lib/entities/m5-backfill';
import { inventory, inventoryExit, rankGroups, type Ranking } from './m5-inventory';
import { psqlDb } from './lib/m4-psql';
import type { Db } from './m4-founder';

// Encode bound JSON without interpolating user strings or source passages into SQL.
function json(value: unknown) {
  const data = Buffer.from(JSON.stringify(value)).toString('hex');
  return "convert_from(decode('" + data + "','hex'),'UTF8')::jsonb";
}
function validateInputs(seed: string, budget: number) {
  if (!/^[a-f0-9]{64}$/u.test(seed) || !Number.isSafeInteger(budget) || budget < 0 || budget > 1048576)
    throw Error('INVALID_PARAMETERS');
}

export function execute(db: Db, seed: string, phase: 'stage' | 'sample', approved?: string, budget = 1048576, expectedBatch?: string, excluded: string[] = []) {
  validateInputs(seed, budget);
  const read = (query: string) => db.exportJson("set local role service_role; set local statement_timeout='90s'; select " + query);
  const context = read(`public.m5_start('${seed}')`) as { published: unknown; anchors: Anchor[]; freeze: string; overhead: number; ranking: Ranking | null };
  const { freeze } = context;
  if (typeof freeze !== 'string' || !/^[a-f0-9]{64}$/u.test(freeze)) throw Error('MISSING_FREEZE');
  const run = hash([freeze, version, seed].join(':'));
  if (approved !== undefined && approved !== run) throw Error('FREEZE_CHANGED');
  const write = (query: string) => {
    if (expectedBatch && expectedBatch !== hash(query)) throw Error('BATCH_CHANGED');
    const count = db.write(`begin isolation level read committed; set local role openpulse_m5_backfill;
      set local statement_timeout='90s'; set local lock_timeout='5s';
      select ${query}; commit;`);
    if (!/^\d+$/u.test(count)) throw Error('WRITE_REFUSED');
    return Number(count);
  };
  const base = { run, freeze, version, seed, phase, dryRun: !approved, budget };
  const heldCounts = () => read(`public.m5_held_counts('${run}')`) as Record<string, number>;
  if (phase === 'sample') {
    const pending = read(`public.m5_pending('${run}')`) as unknown[];
    if (pending.length) {
      const query = `public.m5_recheck('${run}',${json(pending)})`;
      const cost = pending.length * (typeof pending[0] === 'string' ? 4096 : 768);
      const written = approved && cost <= budget ? write(query) : 0;
      return { ...base, batchHash: hash(query), written, held: heldCounts(), status: 'RECHECK_REQUIRED', planned: pending.length };
    }
    const frame = read(`public.m5_frame('${run}')`) as (Link & { queued: boolean })[];
    const eligible = frame.filter(l => !excluded.includes(l.stratum.split('/').slice(2).join('/')));
    const groups = sample(eligible, seed);
    const selected = new Set(groups.flatMap(g => g.selected.map(s => s.id)));
    if (eligible.some(l => l.queued && !selected.has(l.id))) throw Error('SAMPLE_DRIFT');
    const remaining = frame.filter(l => selected.has(l.id) && !l.queued).map(l => l.id).sort();
    const ids = remaining.slice(0, Math.min(128, Math.floor(budget / 1792)));
    const query = `public.m5_sample('${run}',${json(ids)})`;
    const written = approved && ids.length ? write(query) : 0;
    return { ...base, held: heldCounts(), ...precision(groups), excluded, sampleHash: hash([...selected].sort().join(',')),
      batchHash: hash(query), planned: ids.length, written, pendingQueue: remaining.length - written };
  }
  const { registry, revision } = loadPublishedRegistry(context.published);
  const page = read(`public.m5_page('${run}','${seed}')`) as { after: string; remaining: number; groups: string[]; open: number; inactive: string[]; rows: Source[] };
  // A completed full checkpoint can be reused only if its roster, registry,
  // anchors, active IDs and migration still match. Never use a sample draw.
  let ranking = context.ranking;
  if (ranking === null) {
    inventory(db, process.env.M5_INVENTORY_CHECKPOINT, undefined, counts => {
      ranking = rankGroups(counts, page.groups, page.open);
    });
  }
  if (!ranking) throw Error('RANKING_REQUIRED');
  const ranked = new Set(ranking.map(([digest]) => digest));
  const overhead = context.overhead + (context.ranking === null ? ranking.length * 128 : 0);
  const available = Math.min(budget, page.remaining - overhead);
  const result = batch(page.rows, registry, context.anchors, page.after, Math.max(0, available), false, page.groups, page.open, page.inactive, ranked);
  const records = available < 0 || budget < Math.min(overhead, 1048576) ? [] : result.records;
  const after = records.at(-1)?.key ?? page.after;
  const bytes = records.length ? result.bytes + overhead : 0;
  const skipped = records.length ? result.skipped : 0;
  const stopped = records.length < page.rows.length;
  const payload = { run, seed, freeze, version, revision, ranking, after: page.after, records: records.map(rec => ({
    ...rec, spans: rec.spans.filter(s => s.target || s.group),
  })) };
  const query = `public.m5_stage(${json(payload)})`;
  const written = approved && records.length ? write(query) : 0;
  const spans = records.flatMap(r => r.spans);
  const held = heldCounts();
  if (!approved) for (const rec of records) if (rec.hold) held[rec.hold] = (held[rec.hold] ?? 0) + 1;
  return { ...base, held, batchHash: hash(query), cursor: page.after, proposedCursor: after, planned: records.length, written,
    bytes, skipped, stopped, complete: !page.rows.length, candidates: spans.filter(s => s.target).length,
    review: records.length ? result.groups : 0, choices: spans.filter(s => s.group).length };
}

// Optional bounded sweep. Each page commits independently and revalidates the
// original run hash. Never keep running into a second day's allowance.
export function sweep(db: Db, seed: string, run: string, firstBatch: string) {
  const day = () => new Date(Date.now() + 7200000).toISOString().slice(0, 10);
  const start = day();
  let bytes = 0, scanned = 0, skipped = 0, batches = 0;
  let complete = false;
  let held = {};
  while (batches < 128 && bytes < 6291456 && day() === start) {
    const page = execute(db, seed, 'stage', run, Math.min(1048576, 6291456 - bytes),
      batches === 0 ? firstBatch : undefined);
    if (!('complete' in page)) throw Error('STAGE_REQUIRED');
    held = page.held;
    complete = page.complete;
    if (!page.written) break;
    scanned += page.written;
    bytes += page.bytes;
    skipped += page.skipped;
    batches++;
  }
  return { run, seed, version, scanned, skipped, bytes, batches, complete, held };
}

async function main() {
  const args = process.argv.slice(2);
  const excluded = args[0] === 'sample' && args.at(-1)?.startsWith('--exclude=')
    ? args.pop()!.slice(10).split(',').sort() : [];
  if (excluded.some(r => !/^[A-Z_]+(?:\/[A-Z_]+)?$/u.test(r))) throw Error('ARGUMENTS');
  const [phase, seed, output, mode = 'plan', run, ...extra] = args;
  if (phase === 'inventory') {
    const draw = output === 'sample' && process.argv.length === 7 ? { n: Number(mode), seed: run } : undefined;
    if ((!draw && process.argv.length !== 4) || !seed || !process.env.PGDATABASE || !process.env.PGHOST) throw Error('ARGUMENTS');
    const report = inventory(psqlDb(), seed, draw);
    console.log(JSON.stringify(report));
    process.exitCode = inventoryExit(report);
    return;
  }
  if (!output || !process.env.PGDATABASE || !process.env.PGHOST || extra.length ||
      (phase !== 'stage' && phase !== 'sample') || !['plan', 'apply', 'apply-sweep'].includes(mode) || (mode === 'apply-sweep' && phase !== 'stage') ||
      (mode === 'plan' ? !!run : !run)) throw Error('ARGUMENTS');
  const db = psqlDb();
  const plan = execute(db, seed, phase, undefined, 1048576, undefined, excluded);
  let result: typeof plan | ReturnType<typeof sweep> = plan;
  if (mode !== 'plan') {
    if (plan.run !== run || !process.stdin.isTTY) throw Error('HOLD');
    console.log(JSON.stringify(plan));
    const io = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const scope = mode === 'apply-sweep' ? 'up to 128 private batches, 6 MiB total' : 'this private batch';
      if (await io.question('Apply ' + scope + '? Type yes: ') !== 'yes') throw Error('HOLD');
    } finally { io.close(); }
  }
  const fd = openSync(output, 'wx', 0o600);
  try {
    if (mode === 'apply-sweep') result = sweep(db, seed, run, plan.batchHash);
    if (mode === 'apply') result = execute(db, seed, phase, run, 1048576, plan.batchHash, excluded);
    writeFileSync(fd, JSON.stringify(result, null, 2) + '\n');
  } finally {
    closeSync(fd);
  }
  console.log(JSON.stringify(result));
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch(() => { console.error('M5 held. Verify target, freeze, budget and cursor before resuming.'); process.exitCode = 1; });
}
