import { webcrypto } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { scheduledBatch, type Pending } from '../../azure/scheduler/src/discovery/admission-core';
import { admissionPlan, readAdmission } from '../m4-admission';
import type { Db } from '../m4-founder';
import { psqlDb } from '../lib/m4-psql';
import { execute } from '../m5-backfill';
import { inventory, inventoryExit } from '../m5-inventory';

const target = 'openpulse_rehearsal';
const guard = `do $$ begin if current_database()<>'openpulse_rehearsal' then
  raise exception 'REHEARSAL_ONLY'; end if; end $$;`;

export function rehearsalDb(db: Db, env: Readonly<Record<string, string | undefined>>): Db {
  if (env.PGDATABASE !== target || !env.PGHOST || env.PGSERVICE || env.ENTITY_REVIEW_ADMISSION_ENABLED === 'true')
    throw Error('REHEARSAL_ONLY');
  return {
    exportJson(query) { return db.exportJson(guard + '\n' + query); },
    write(query) {
      const prefix = 'begin isolation level read committed;';
      if (!query.startsWith(prefix)) throw Error('TRANSACTION_REQUIRED');
      return db.write(prefix + '\n' + guard + '\n' + query.slice(prefix.length));
    },
  };
}

// One-shot signing ceremony. Never load a founder key, take arbitrary signing
// input, export the private key, emit a signature or pin a database approval.
export async function rehearsalKey() {
  const { subtle } = webcrypto;
  const pair = await subtle.generateKey('Ed25519', false, ['sign', 'verify']);
  if (!('privateKey' in pair)) throw Error('KEY_PAIR_REQUIRED');
  const data = Buffer.from('openpulse_rehearsal/m4-test-only');
  const signature = await subtle.sign('Ed25519', pair.privateKey, data);
  if (pair.privateKey.extractable || !await subtle.verify('Ed25519', pair.publicKey, signature, data)
    || await subtle.verify('Ed25519', pair.publicKey, signature, Buffer.from('m4-founder-v1')))
    throw Error('KEY_ISOLATION');
  return { rehearsalOnly: true, selfTest: true, privateKeyExportable: false };
}

export function firstArticles(db: Db): Db {
  return { write: query => db.write(query), exportJson(query) {
    const value = db.exportJson(query);
    if (!query.includes('select public.m5_page(')) return value;
    const page = value as { after: string; rows: { key: string }[] };
    const rows = page.rows.slice(0, 100);
    if (page.after || rows.length !== 100 || rows.some(row => !row.key.startsWith('articles/')))
      throw Error('FRESH_100_ARTICLES_REQUIRED');
    return { ...page, rows };
  } };
}

async function approve() {
  if (!process.stdin.isTTY) throw Error('PRIVATE_TERMINAL_REQUIRED');
  const io = createInterface({ input: process.stdin, output: process.stdout });
  try {
    if (await io.question('Apply this one rehearsal batch? Type yes: ') !== 'yes') throw Error('CANCELLED');
  } finally { io.close(); }
}

async function stage(db: Db, seed: string, apply: boolean) {
  const bounded = firstArticles(db);
  const plan = execute(bounded, seed, 'stage');
  if (!('cursor' in plan) || plan.planned !== 100 || plan.cursor || !plan.batchHash) throw Error('STAGE_LIMIT');
  if (!apply) return { planned: plan.planned, bytes: plan.bytes };
  await approve();
  const result = execute(bounded, seed, 'stage', plan.run, 1048576, plan.batchHash);
  if (!('cursor' in result) || result.written !== 100) throw Error('STAGE_COUNT');
  return { staged: result.written, bytes: result.bytes, links: result.candidates, groups: result.review };
}

async function admit(db: Db, scheduled: boolean, apply: boolean) {
  if (!scheduled) {
    const plan = admissionPlan(readAdmission(db, 'admit'));
    if (plan.count !== 100) throw Error('MANUAL_COUNT');
    if (!apply) return { planned: plan.count };
    await approve();
    const jobs = Number(db.write(plan.sql));
    if (jobs !== 100) throw Error('MANUAL_RESULT');
    return { jobs };
  }
  const role = 'set local role openpulse_m4_admission;';
  const page = db.exportJson(role + 'select public.m4_admit(null::jsonb,true)') as Pending;
  const batch = scheduledBatch(page);
  if (!batch.jobs.length || batch.jobs.length > 100) throw Error('SCHEDULED_COUNT');
  if (!apply) return { planned: batch.jobs.length };
  await approve();
  const hex = Buffer.from(JSON.stringify(batch)).toString('hex');
  const result = JSON.parse(db.write(`begin isolation level read committed; ${role}
    set local lock_timeout='3s'; set local statement_timeout='45s';
    select public.m4_admit(convert_from(decode('${hex}','hex'),'UTF8')::jsonb,true); commit;`));
  if (result.jobs !== batch.jobs.length) throw Error('SCHEDULED_RESULT');
  return { jobs: result.jobs, groups: result.groupsAdded, overflow: result.overflow };
}

async function run(args: string[]) {
  const [mode, action = 'plan', seed] = args;
  if (mode === 'key' && args.length === 1) return rehearsalKey();
  if (!['plan', 'apply'].includes(action) || args.length > 3) throw Error('ARGUMENTS');
  const db = rehearsalDb(psqlDb(), process.env);
  if (mode === 'measure' && args.length === 1) return db.exportJson(`select jsonb_build_object(
    'bytes',sum(pg_total_relation_size(oid)), 'groups',(select count(*) from public.entity_m4_groups),
    'openGroups',(select count(*) from public.entity_m4_groups g join public.entity_m4_queue q on q.id=g.ticket
      where q.closed_at is null),
    'openHistorical',(select count(*) from public.entity_m4_groups g join public.entity_m4_queue q on q.id=g.ticket
      where q.closed_at is null and g.historical),
    'seen',(select count(*) from public.entity_m4_seen), 'staged',coalesce((select sum(scanned) from public.entity_m5_cursor),0))
    from pg_class where relnamespace='public'::regnamespace and relkind='r'
    and (relname ~ '^entity_m[45]_' or relname='entity_dependencies')`);
  if (['manual','scheduled'].includes(mode) && !seed) return admit(db, mode === 'scheduled', action === 'apply');
  if (!seed || !/^[a-f0-9]{64}$/u.test(seed)) throw Error('SEED');
  if (mode === 'inventory' && action === 'plan') {
    const report = inventory(db, undefined, { n: 500, seed });
    process.exitCode = inventoryExit(report);
    return report;
  }
  if (mode === 'stage') return stage(db, seed, action === 'apply');
  throw Error('ARGUMENTS');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const start = Date.now();
  run(process.argv.slice(2)).then(result => {
    console.log(JSON.stringify({ result, durationMs: Date.now() - start }));
  }).catch(() => { console.error('Rehearsal stopped. Check the target, grants and batch state.'); process.exitCode = 1; });
}
