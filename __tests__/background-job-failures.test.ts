import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Alert, AlertEvent, Entity } from '@/types';
import { updateBaseline, detectShifts } from '@/lib/ai/narrative-shift';
import { deliverAlert, evaluateAlerts } from '@/lib/ai/alerts';

vi.mock('@/lib/ai/sentiment', () => ({ getWeightedSentiment: async () => ({ sample_count: 3, weighted_score: -0.8 }) }));
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => { throw new Error('UNEXPECTED_CLIENT'); } }));
const webhook = vi.hoisted(() => ({ post: vi.fn(async () => ({ status: 200 })) }));
vi.mock('@/lib/http/safe-webhook', () => ({ postWebhook: webhook.post }));

function database(results: Record<string, { data?: unknown; error?: unknown; count?: number }>) {
  const writes: unknown[] = [];
  const client = { from: (table: string) => {
    const chain: Record<string, unknown> = {};
    for (const method of ['select', 'eq', 'gte', 'neq', 'order', 'limit', 'range', 'single', 'maybeSingle', 'filter']) chain[method] = () => chain;
    for (const method of ['update', 'insert']) chain[method] = (value: unknown) => { writes.push(value); return chain; };
    chain.then = (resolve: (value: unknown) => void) => resolve({ data: null, error: null, ...results[table] });
    return chain;
  } };
  return { client: client as unknown as SupabaseClient, writes };
}

beforeEach(() => { vi.stubEnv('RESEND_API_KEY', 'fixture'); });
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

it('baseline query failures are not converted into valid empty baselines', async () => {
  const db = database({ sentiment_scores: { error: new Error('unavailable') } });
  await expect(updateBaseline('entity', db.client)).rejects.toThrow('unavailable');
  expect(db.writes).toEqual([]);
});

it('failed shift resolution is visible to the execution ledger caller', async () => {
  const db = database({ articles: { data: [] }, narrative_shifts: { error: new Error('write failed') } });
  await expect(detectShifts('entity', db.client)).rejects.toThrow('write failed');
});

it('a successful webhook cannot hide failed email delivery', async () => {
  const db = database({});
  const send = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('', { status: 503 }));
  const result = await deliverAlert({ id: 'event' } as AlertEvent,
    { delivery_email: 'fixture@example.test', delivery_webhook: 'https://example.test/hook' } as Alert,
    { id: 'entity', name: 'Fixture' } as Entity, null, db.client);
  expect(result).toBe('failed');
  expect(send).toHaveBeenCalledTimes(1);
  expect(webhook.post).toHaveBeenCalledWith('https://example.test/hook', expect.any(Object), { timeoutMs: 15_000 });
  expect(db.writes).toContainEqual(expect.objectContaining({ delivery_status: 'failed' }));
});

it('an exhausted alert claim performs no delivery or event insert', async () => {
  const db = database({ alerts: { data: [{ id: 'alert', entity_id: 'entity', condition_type: 'sentiment_below', threshold_value: 0 }] } });
  const rpc = vi.fn(async () => ({ data: [{ out_outcome: 'retry_exhausted', out_window: '2026-09-27T16:00:00Z' }], error: null }));
  Object.assign(db.client, { rpc });
  const send = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('MUST_NOT_SEND'));
  await expect(evaluateAlerts('entity', db.client)).rejects.toThrow('INCOMPLETE');
  expect(send).not.toHaveBeenCalled();
  expect(db.writes).toEqual([]);
});

it('a deadline does not consume attempts for alerts that have not started', async () => {
  const db = database({ alerts: { data: [{ id: 'alert', entity_id: 'entity' }] } });
  const rpc = vi.fn();
  Object.assign(db.client, { rpc });
  await expect(evaluateAlerts('entity', db.client, { ledger: db.client,
    window: '2026-09-27T16:00:00Z', deadline: Date.now() - 1,
  })).rejects.toThrow('INCOMPLETE');
  expect(rpc).not.toHaveBeenCalled();
});
