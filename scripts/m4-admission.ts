import { createInterface } from 'node:readline/promises';
import { loadPublishedRegistry } from '../azure/scheduler/src/discovery/worker';
import { admission, changedKeys, shortlist, workload, type Job, type Rejections } from '../lib/entities/m4-admission';
import type { Db } from './m4-founder';

type Mode = 'admit' | 'recheck' | 'weekly' | 'workload';
function weekDate(day: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(day) || new Date(day).toISOString().slice(0, 10) !== day ||
    new Date(day).getUTCDay() !== 1) throw Error('MONDAY_REQUIRED');
  return day;
}

// Compare registry projections only. A digest lookup selects job IDs before
// any compact payload or source joins, even across skipped publications.
function targetedFilter(db: Pick<Db, 'exportJson'>) {
  const snapshots = db.exportJson(`with ctx as (select public.m3_discovery_registry() as current)
    select jsonb_build_object('latest',current,'prior',coalesce((select jsonb_agg(jsonb_build_object(
      'revision',revision,'input',input,'canonicalIds',canonical_ids,
      'policeReviewUntil',to_char(police_review_until,'YYYY-MM-DD')))
      from public.entity_discovery_v2_registry r where revision<>current->>'revision'
      and exists(select from public.entity_m4_seen s where s.unmatched and s.revision=r.revision
        and s.expires_at>now())), '[]')) from ctx`) as { latest: unknown; prior: unknown[] };
  const latest = loadPublishedRegistry(snapshots.latest);
  const keys = snapshots.prior.flatMap(snapshot => {
    const old = loadPublishedRegistry(snapshot);
    return changedKeys(old.registry, latest.registry).map(digest => ({ digest, revision: old.revision }));
  });
  const hex = Buffer.from(JSON.stringify(keys)).toString('hex');
  return `and ctx.projection->>'revision'='${latest.revision}' and q.job_id in (
    select distinct u.job from jsonb_to_recordset(convert_from(decode('${hex}','hex'),'UTF8')::jsonb)
      as d(digest text, revision text)
    join public.entity_m4_unmatched u on u.digest=decode(d.digest,'hex')
    join public.entity_m4_seen s on s.job=u.job and s.revision=d.revision
    where s.expires_at>now() order by u.job limit 100)`;
}

export function founderDay(db: Pick<Db, 'exportJson'>) {
  const summary = db.exportJson(`with local_day as (select (now() at time zone 'Africa/Johannesburg')::date today)
    select jsonb_build_object('open',count(*) filter(where closed_at is null),
      'added',count(*) filter(where (opened_at at time zone 'Africa/Johannesburg')::date=(select today from local_day)),
      'monday',(select date_trunc('week',today::timestamp)::date from local_day))
    from public.entity_m4_groups g join public.entity_m4_queue q on g.ticket=q.id`) as
    { open: number; added: number; monday: string };
  return `Open review groups: ${summary.open}. New groups today: ${summary.added}. Weekly list starts ${summary.monday}.`;
}

// Workload must run against M3 alone. All projections are read-only and use
// the same registry snapshot as the jobs and current active IDs.
export function readAdmission(db: Pick<Db, 'exportJson'>, mode: Mode, monday = '') {
  const report = mode === 'weekly' || mode === 'workload';
  const bounds = report ? `and (coalesce(m.saved_at,q.enqueued_at) at time zone 'Africa/Johannesburg')::date
    between date '${weekDate(monday)}' and date '${monday}' + 6` : '';
  let filter = mode === 'admit' ? `and not exists(select from public.entity_m4_seen s where s.job=q.job_id
    and not (s.parked and q.state='saved'))` : '';
  if (mode === 'recheck') filter = targetedFilter(db);
  const rejections = mode === 'weekly' ? `(select jsonb_object_agg(fingerprint,jsonb_build_object(
    'records',records,'publishers',publishers)) from public.entity_m4_shortlist_rejections)` : 'null::jsonb';
  const data = db.exportJson(`set local statement_timeout='60s';
    with ctx as materialized (select public.m3_discovery_registry() projection),
    page as materialized (
      select q.*,m.payload,coalesce(m.saved_at,q.enqueued_at) as observed
      from public.entity_discovery_v2_queue q cross join ctx
      left join public.entity_discovery_v2_mentions m using(job_id)
      where q.state in ('saved','parked') ${bounds} ${filter} order by q.job_id ${report ? '' : 'limit 100'}
    ), records as (
      select p.job_id, jsonb_build_object('id',p.job_id::text,
        'day',(p.observed at time zone 'Africa/Johannesburg')::date,
        'pointer',p.source||'/'||p.record_id,'parked',p.state='parked',
        'publisher',case when p.source='articles' then a.source_name
          else d.metadata->>'publisher' end,
        'unsafe',coalesce((case when p.source='articles' then a.title||coalesce(E'\\n\\n'||a.content,'')
          else d.pages->p.page_offset->>'text' end) ~ '([0-9][[:space:].-]*){12}[0-9]',true),
        'entries',coalesce(p.payload->'entries','[]')) data
      from page p left join public.articles a on a.id=p.article_id
      left join public.official_document_versions d on p.source='official_document_versions'
       and (d.source_key,d.native_id,d.raw_sha256,d.metadata_sha256,d.download_reference,d.parser_version)
       =(p.document_ref->>0,p.document_ref->>1,p.document_ref->>2,p.document_ref->>3,p.document_ref->>4,p.document_ref->>5)
    ) select jsonb_build_object('projection',projection,'rejected',coalesce(${rejections},'{}'),
      'active',coalesce((select jsonb_agg(id) from public.entities where active and type='person'),'[]'),
      'jobs',coalesce((select jsonb_agg(data order by job_id) from records),'[]')) from ctx`) as {
        jobs: Job[]; projection: unknown; active: string[]; rejected: Rejections };
  const { registry, revision } = loadPublishedRegistry(data.projection);
  const active = new Set(data.active);
  return { ...data, revision, registry: { ...registry, people: registry.people.filter(p => active.has(p.id)) } };
}

export function admissionPlan(data: ReturnType<typeof readAdmission>) {
  const jobs = data.jobs.map(job => admission(job, data.registry));
  const encoded = Buffer.from(JSON.stringify({ revision: data.revision, jobs })).toString('hex');
  const sql = `begin isolation level read committed; set local lock_timeout='3s'; set local statement_timeout='45s';
    set local role service_role;
    select public.m4_admit(convert_from(decode('${encoded}','hex'),'UTF8')::jsonb); commit;`;
  return { count: jobs.length, sql };
}

async function approve() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw Error('PRIVATE_TERMINAL_REQUIRED');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    if (await rl.question('Type yes to record this batch: ') !== 'yes') throw Error('CANCELLED');
  } finally { rl.close(); }
}

export async function admissionCommand(db: Db, args: string[]) {
  const [mode, param, row, action] = args;
  if (mode === 'day' && args.length === 1) {
    console.log(founderDay(db));
    return;
  }
  if (mode === 'admit' || mode === 'recheck') {
    if (args.length > 2 || !['plan', 'apply'].includes(param ?? 'plan')) throw Error('ARGUMENTS');
    const plan = admissionPlan(readAdmission(db, mode));
    console.log(JSON.stringify({ mode, jobs: plan.count }));
    if (param === 'apply' && plan.count) {
      await approve();
      const processed = Number(db.write(plan.sql));
      if (!Number.isSafeInteger(processed)) throw Error('UNCONFIRMED');
      console.log(JSON.stringify({ processed }));
    }
    return;
  }
  if (mode === 'workload' && args.length === 2) {
    const { jobs, registry } = readAdmission(db, mode, param);
    console.log(JSON.stringify(workload(jobs, registry, param)));
    return;
  }
  if (!process.stdout.isTTY || !['weekly', 'reject-weekly'].includes(mode)) throw Error('PRIVATE_TERMINAL_REQUIRED');
  const { jobs, registry, rejected } = readAdmission(db, 'weekly', param);
  const list = shortlist(jobs, registry, rejected);
  if (mode === 'weekly' && args.length === 2) {
    list.forEach(({ name, records, publishers, examples }, i) =>
      console.log(JSON.stringify({ row: i + 1, name, records, publishers, examples })));
    console.log('Private research leads only. No person or link has been created.');
    return;
  }
  const item = list[Number(row) - 1];
  if (mode !== 'reject-weekly' || args.length > 4 || !item || !['plan', 'apply'].includes(action ?? 'plan'))
    throw Error('ARGUMENTS');
  const { name, key, records, publishers } = item;
  console.log(JSON.stringify({ reject: name, records, publishers }));
  if (action === 'apply') {
    await approve();
    const result = db.write(`begin; insert into public.entity_m4_shortlist_rejections as prior
      (fingerprint,records,publishers) values ('${key}',${records},${publishers})
      on conflict(fingerprint) do update set records=excluded.records,publishers=excluded.publishers,recorded_at=now()
      where excluded.records>=prior.records+2 and excluded.publishers>prior.publishers returning 1; commit;`);
    if (result !== '1') throw Error('STALE_REJECTION');
  }
}
