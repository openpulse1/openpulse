import postgres from 'postgres';
import { loadPublishedRegistry } from './worker';
import { admission, type Job } from '../../../../lib/entities/m4-admission';
import type { Counts } from '../admission-run';

export type Pending = { projection: unknown; active: string[]; jobs: Pick<Job, 'id' | 'entries'>[] };
export function scheduledBatch(data: Pending) {
  const { revision, registry } = loadPublishedRegistry(data.projection);
  const active = new Set(data.active);
  const current = { ...registry, people: registry.people.filter(p => active.has(p.id)) };
  return { revision, jobs: data.jobs.map(job => admission(job, current)) };
}

export async function scheduledAdmission(env: NodeJS.ProcessEnv): Promise<Counts> {
  const password = env.M4_ADMISSION_PASSWORD;
  const host = env.M4_ADMISSION_HOST;
  if (!password || !host || !/^[a-z0-9-]+\.postgres\.database\.azure\.com$/u.test(host)) throw Error('M4_CONFIG');
  const db = postgres({ host, database: 'openpulse', username: 'openpulse_m4_runner', password,
    ssl: { rejectUnauthorized: true, servername: host }, max: 1, connect_timeout: 8, prepare: false,
    onnotice: () => undefined });
  try {
    return await runAdmissionTransaction(db);
  } finally {
    await db.end({ timeout: 3 });
  }
}

export async function runAdmissionTransaction(db: postgres.Sql): Promise<Counts> {
  return await db.begin(async sql => {
    await sql.unsafe("set local role openpulse_m4_admission");
    await sql.unsafe("set local statement_timeout='45s'");
    await sql.unsafe("set local lock_timeout='3s'");
    const [page] = await sql`select public.m4_admit(null::jsonb,true) as data`;
    const payload = JSON.stringify(scheduledBatch(page!.data));
    const [result] = await sql`select public.m4_admit(${payload}::text::jsonb,true) as counts`;
    return result!.counts as Counts;
  });
}
