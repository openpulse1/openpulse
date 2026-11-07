import { describe, expect, it } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { detectShifts } from '@/lib/ai/narrative-shift';

const ENTITY = 'ec351635-b87a-4e60-bc73-f67ebd47f973';
const NOW = Date.parse('2026-11-06T16:10:00Z');

/** Eleven articles from three sources this week and none last week: a sustained-attention shift. */
function snapshot() {
  const rows = Array.from({ length: 11 }, (_, index) => ({
    id: `a${index}`, title: `t${index}`, source_name: `source-${index % 3}`, platform: 'rss',
    published_at: new Date(NOW - (index + 1) * 3_600_000).toISOString(),
    created_at: new Date(NOW - (index + 1) * 3_600_000).toISOString(),
    entity_mentions: [{ entity_id: ENTITY, sentiment_score: -0.4 }],
  }));
  return { rows, now: NOW };
}

/**
 * A minimal stand-in for the narrative_shifts table that behaves like supabase-js:
 * maybeSingle() errors when more than one row matches, as PostgREST does.
 */
function fakeDb(activeRows: number, insertError: { code: string; message: string } | null = null) {
  const calls: string[] = [];
  const builder = (table: string) => {
    let op = 'select';
    const chain: Record<string, unknown> = {};
    const rows = () => (table === 'narrative_shifts' && op === 'select' ? Array.from({ length: activeRows }, (_, i) => ({ id: `s${i}` })) : []);
    Object.assign(chain, {
      select: () => chain, eq: () => chain, order: () => chain,
      limit: (n: number) => { calls.push(`${table}.${op}.limit(${n})`); return Promise.resolve({ data: rows().slice(0, n), error: null }); },
      maybeSingle: () => {
        calls.push(`${table}.${op}.maybeSingle`);
        const data = rows();
        return Promise.resolve(data.length > 1
          ? { data: null, error: { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' } }
          : { data: data[0] ?? null, error: null });
      },
      insert: () => { op = 'insert'; calls.push(`${table}.insert`); return chain; },
      single: () => Promise.resolve(insertError ? { data: null, error: insertError } : { data: { id: 'new' }, error: null }),
    });
    return chain;
  };
  return { db: { from: builder } as unknown as SupabaseClient, calls };
}

describe('detectShifts with an existing active shift', () => {
  it('treats two active shifts for one entity as already active instead of failing', async () => {
    const { db, calls } = fakeDb(2);
    await expect(detectShifts(ENTITY, db, snapshot())).resolves.toEqual([]);
    expect(calls).not.toContain('narrative_shifts.insert');
  });

  it('still inserts when no shift is active', async () => {
    const { db, calls } = fakeDb(0);
    await expect(detectShifts(ENTITY, db, snapshot())).resolves.toHaveLength(1);
    expect(calls).toContain('narrative_shifts.insert');
  });

  it('treats a concurrent insert refused by the one-active-shift index as already active', async () => {
    const { db } = fakeDb(0, { code: '23505', message: 'duplicate key value violates unique constraint "narrative_shifts_one_active_per_entity"' });
    await expect(detectShifts(ENTITY, db, snapshot())).resolves.toEqual([]);
  });

  it('still fails on any other insert error', async () => {
    const { db } = fakeDb(0, { code: '42501', message: 'permission denied' });
    await expect(detectShifts(ENTITY, db, snapshot())).rejects.toMatchObject({ code: '42501' });
  });
});
