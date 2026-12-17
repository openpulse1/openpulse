import postgres from 'postgres';
import type { Counts } from '../admission-run';
import { runAdmissionTransaction, type AdmissionDb } from './admission-core';

export { runAdmissionTransaction, scheduledBatch, type Pending } from './admission-core';

export async function scheduledAdmission(env: NodeJS.ProcessEnv): Promise<Counts> {
  const password = env.M4_ADMISSION_PASSWORD;
  const host = env.M4_ADMISSION_HOST;
  if (!password || !host || !/^[a-z0-9-]+\.postgres\.database\.azure\.com$/u.test(host)) throw Error('M4_CONFIG');
  const db = postgres({ host, database: 'openpulse', username: 'openpulse_m4_runner', password,
    ssl: { rejectUnauthorized: true, servername: host }, max: 1, connect_timeout: 8, prepare: false,
    onnotice: () => undefined });
  try {
    return await runAdmissionTransaction(db as unknown as AdmissionDb);
  } finally {
    await db.end({ timeout: 3 });
  }
}
