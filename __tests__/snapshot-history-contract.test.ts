import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

const captured = vi.hoisted(() => ({ prepare: null as unknown }));
vi.mock('@/lib/cron/entity-route', () => ({ entityJobRoute: (options: { prepare: unknown }) => {
  captured.prepare = options.prepare;
  return vi.fn();
} }));
vi.mock('@/lib/auth/cron', () => ({ verifyCronSecret: () => false }));
import { GET } from '@/app/api/cron/daily-snapshots/route';
import { NextRequest } from 'next/server';

type Row = Record<string, unknown>;
function database(initial?: Row, failUpdate = false) {
  let history = initial && { ...initial };
  let snapshots = 0;
  const columns = new Set(['entity_id', 'narrative_tag', 'first_seen', 'last_seen', 'total_mentions', 'peak_day']);
  const db = { from(table: string) {
    const result: { data: unknown; error: unknown } = { data: [], error: null };
    const query = {
      select() {
        if (table === 'narrative_shifts') result.data = [{ entity_id: 'e1', narrative_tag: 'service delivery', magnitude: 2 }];
        return query;
      },
      eq() { return query; }, gte() { return query; }, lt() { return query; }, order() { return query; }, range() { return query; },
      upsert(row: Row, options?: { ignoreDuplicates?: boolean }) {
        if (table === 'entity_daily_snapshots') snapshots++;
        if (table === 'narrative_history') {
          const invalid = Object.keys(row).find(key => !columns.has(key));
          if (invalid) result.error = new Error(`unknown column: ${invalid}`);
          else if (!row.first_seen) result.error = new Error('first_seen is required');
          else if (!history || !options?.ignoreDuplicates) history = { ...history, ...row };
        }
        return query;
      },
      update(row: Row) {
        if (failUpdate) result.error = new Error('history update failed');
        else history = { ...history, ...row };
        return query;
      },
      then(resolve: (value: typeof result) => unknown) { return Promise.resolve(result).then(resolve); },
    };
    return query;
  } };
  return { db: db as unknown as SupabaseClient, history: () => history, snapshots: () => snapshots };
}
async function run(db: SupabaseClient) {
  const prepare = captured.prepare as (db: SupabaseClient, ledger: SupabaseClient, window: string) => Promise<{ work: (id: string) => Promise<number> }>;
  return (await prepare(db, db, '2026-09-28T00:00:00Z')).work('e1');
}
beforeEach(() => vi.stubEnv('AGENT_RETENTION_PURGE_ENABLED', 'false'));
describe('daily snapshot live history contract', () => {
  it('creates history using existing columns and supplies required first_seen', async () => {
    const state = database();
    expect(await run(state.db)).toBe(1);
    expect(state.history()?.first_seen).toEqual(expect.any(String));
    expect(state.history()?.total_mentions).toBe(1);
  });
  it('preserves first observation, counters and peak date across retries', async () => {
    const previous = { first_seen: '2026-01-01T00:00:00Z', total_mentions: 42, peak_day: '2026-02-03' };
    const state = database(previous);
    await run(state.db);
    await run(state.db);
    expect(state.history()).toMatchObject(previous);
    expect(state.history()?.last_seen).toEqual(expect.any(String));
  });
  it('propagates history failure after snapshot persistence for the resumable ledger', async () => {
    const state = database(undefined, true);
    await expect(run(state.db)).rejects.toThrow('history update failed');
    expect(state.snapshots()).toBe(1);
  });
  it('rejects unauthenticated calls', async () => {
    expect((await GET(new NextRequest('https://example.test/api/cron/daily-snapshots'))).status).toBe(401);
  });
});
