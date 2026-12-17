import { loadPublishedRegistry } from './worker';
import { admission, type Job } from '../../../../lib/entities/m4-admission';
import type { Counts } from '../admission-run';

// Kept free of the 'postgres' package: the website type check reaches this file
// through the root tests, and only the scheduler installs that driver.
export type AdmissionSql = {
  unsafe(query: string): PromiseLike<unknown>;
  (strings: TemplateStringsArray, ...values: unknown[]): PromiseLike<Array<Record<string, unknown>>>;
};
export type AdmissionDb = { begin<T>(work: (sql: AdmissionSql) => Promise<T>): Promise<T> };

export type Pending = { projection: unknown; active: string[]; jobs: Pick<Job, 'id' | 'entries'>[] };
export function scheduledBatch(data: Pending) {
  const { revision, registry } = loadPublishedRegistry(data.projection);
  const active = new Set(data.active);
  const current = { ...registry, people: registry.people.filter(p => active.has(p.id)) };
  return { revision, jobs: data.jobs.map(job => admission(job, current)) };
}

export async function runAdmissionTransaction(db: AdmissionDb): Promise<Counts> {
  return await db.begin(async sql => {
    await sql.unsafe("set local role openpulse_m4_admission");
    await sql.unsafe("set local statement_timeout='45s'");
    await sql.unsafe("set local lock_timeout='3s'");
    const [page] = await sql`select public.m4_admit(null::jsonb,true) as data`;
    const payload = JSON.stringify(scheduledBatch(page!.data as Pending));
    const [result] = await sql`select public.m4_admit(${payload}::text::jsonb,true) as counts`;
    return result!.counts as Counts;
  });
}
