import { it, expect, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { queueResearch } from '../lib/entities/m6/research';
import { resolveSubjects } from '../lib/entities/m6/subject';
import { selectEvidence } from '../lib/entities/m6/evidence';

it('only queues eligible gaps behind the separate opt-in, without raw questions', async () => {
  const upsert = vi.fn(()=>({ abortSignal:async()=>({error:null}) }));
  const from = vi.fn(()=>({ upsert }));
  const db = { from } as unknown as SupabaseClient;
  const q = 'What happened to the EFF?';
  const r = resolveSubjects(q,{people:[],offices:[]},'2026-12-18');
  const s = selectEvidence(r,[]);
  const signal = new AbortController().signal;
  expect(await queueResearch(db,false,'scope',q,r,s,signal)).toBe(false);
  expect(await queueResearch(db,true,'scope',q,r,{...s,outcome:'sufficient'},signal)).toBe(false);
  expect(from).not.toHaveBeenCalled();
  expect(await queueResearch(db,true,'scope',q,r,s,signal)).toBe(true);
  expect(JSON.stringify(upsert.mock.calls)).not.toContain(q);
});
