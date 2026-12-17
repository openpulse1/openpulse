import { createHash } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Selection } from './evidence';
import type { Resolution } from './subject';

const digest = (s: string) => createHash('sha256').update(s).digest('hex');
// Admission only. Execution, source selection and the shared spend ledger require a separate rollout.
export async function queueResearch(db: SupabaseClient, enabled: boolean, scope: string, question: string,
  r: Resolution, s: Selection, signal: AbortSignal) {
  if (!enabled || !scope || r.blocked || s.outcome !== 'insufficient' || signal.aborted ||
    (!s.ids.length && !r.subjects.length && !r.unknown) || /(?:\d[\s-]*){13}|@/u.test(question)) return false;
  const request = { subjects:s.ids, topics:r.subjects.slice(0,8).map(t=>t.name), name:r.unknown,
    period:r.window, kind:s.kind, gaps:s.missing };
  const row = { scope_digest:digest(scope), request_digest:digest(JSON.stringify([request,question])), request };
  try {
    const { error } = await db.from('entity_research_jobs').upsert(row,
      { onConflict:'scope_digest,request_digest', ignoreDuplicates:true }).abortSignal(signal);
    return !error;
  } catch { return false; }
}
