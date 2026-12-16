import { closeSync, openSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { loadPublishedRegistry } from '../azure/scheduler/src/discovery/worker';
import { batch, hash, precision, sample, version, type Anchor, type Link, type Source } from '../lib/entities/m5-backfill';
import { psqlDb } from './lib/m4-psql';
import type { Db } from './m4-founder';

// Encode bound JSON without interpolating user strings or source passages into SQL.
function json(value: unknown) {
  const data = Buffer.from(JSON.stringify(value)).toString('hex');
  return "convert_from(decode('" + data + "','hex'),'UTF8')::jsonb";
}
export function execute(db: Db, seed: string, phase: 'stage' | 'sample', approved?: string, budget = 1048576, expectedBatch?: string) {
  if (!/^[a-f0-9]{64}$/u.test(seed) || !Number.isSafeInteger(budget) || budget < 0 || budget > 1048576)
    throw Error('INVALID_PARAMETERS');
  const read = (query: string) => db.exportJson("set local role service_role; set local statement_timeout='90s'; select " + query);
  const freeze = read('to_jsonb(public.m5_freeze())');
  if (typeof freeze !== 'string' || !/^[a-f0-9]{64}$/u.test(freeze)) throw Error('MISSING_FREEZE');
  const run = hash([freeze, version, seed].join(':'));
  if (approved !== undefined && approved !== run) throw Error('FREEZE_CHANGED');
  const write = (query: string) => {
    if (expectedBatch && expectedBatch !== hash(query)) throw Error('BATCH_CHANGED');
    const count = db.write(`begin isolation level read committed; set local role service_role;
      set local statement_timeout='90s'; set local lock_timeout='5s';
      do $$ begin if public.m5_freeze() is distinct from '${freeze}' then raise exception 'DRIFT'; end if; end $$;
      select ${query}; commit;`);
    if (!/^\d+$/u.test(count)) throw Error('WRITE_REFUSED');
    return Number(count);
  };
  const base = { run, freeze, version, seed, phase, dryRun: !approved, budget };
  if (phase === 'sample') {
    const frame = read(`public.m5_frame('${run}')`) as (Link & { queued: boolean })[];
    const groups = sample(frame, seed);
    const selected = new Set(groups.flatMap(g => g.selected.map(s => s.id)));
    if (frame.some(l => l.queued && !selected.has(l.id))) throw Error('SAMPLE_DRIFT');
    const remaining = frame.filter(l => selected.has(l.id) && !l.queued).map(l => l.id).sort();
    const ids = remaining.slice(0, Math.min(128, Math.floor(budget / 4096)));
    const query = `public.m5_sample('${run}',${json(ids)})`;
    const written = approved && ids.length ? write(query) : 0;
    return { ...base, ...precision(groups), sampleHash: hash([...selected].sort().join(',')),
      batchHash: hash(query), planned: ids.length, written, pendingQueue: remaining.length - written };
  }
  const context = read('public.m5_context()') as { published: unknown; anchors: Anchor[] };
  const { registry, revision } = loadPublishedRegistry(context.published);
  const page = read(`public.m5_page('${run}')`) as { after: string; rows: Source[] };
  const { records, after, bytes, stopped } = batch(page.rows, registry, context.anchors, page.after, budget);
  const payload = { run, version, revision, after: page.after, records };
  const query = `public.m5_stage(${json(payload)})`;
  const written = approved && records.length ? write(query) : 0;
  const spans = records.flatMap(r => r.spans);
  return { ...base, batchHash: hash(query), cursor: page.after, proposedCursor: after, planned: records.length, written,
    bytes, stopped, complete: !page.rows.length, candidates: spans.filter(s => s.target).length,
    review: spans.filter(s => !s.target).length };
}

async function main() {
  const [phase, seed, output, mode = 'plan', run, ...extra] = process.argv.slice(2);
  if (!output || !process.env.PGDATABASE || !process.env.PGHOST || extra.length ||
      (phase !== 'stage' && phase !== 'sample') || !['plan', 'apply'].includes(mode) ||
      (mode === 'apply' ? !run : !!run)) throw Error('ARGUMENTS');
  const db = psqlDb();
  const plan = execute(db, seed, phase);
  let result = plan;
  if (mode === 'apply') {
    if (plan.run !== run || !process.stdin.isTTY) throw Error('HOLD');
    console.log(JSON.stringify(plan));
    const io = createInterface({ input: process.stdin, output: process.stdout });
    try {
      if (await io.question('Apply this private batch? Type yes: ') !== 'yes') throw Error('HOLD');
    } finally { io.close(); }
  }
  const fd = openSync(output, 'wx', 0o600);
  try {
    if (mode === 'apply') result = execute(db, seed, phase, run, 1048576, plan.batchHash);
    writeFileSync(fd, JSON.stringify(result, null, 2) + '\n');
  } finally {
    closeSync(fd);
  }
  console.log(JSON.stringify(result));
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch(() => { console.error('M5 held. Verify target, freeze, budget and cursor before resuming.'); process.exitCode = 1; });
}
