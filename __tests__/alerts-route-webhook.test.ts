import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({ createAlert: vi.fn(async () => ({ id: 'alert-1' })) }));
vi.mock('@/lib/auth/cron', () => ({ verifyCronSecret: () => true }));
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => ({}) }));
vi.mock('@/lib/ai/alerts', () => ({ createAlert: h.createAlert, getClientAlerts: vi.fn() }));
import { POST } from '@/app/api/alerts/route';

const base = { client_id: 'c', entity_id: 'e', alert_name: 'n', condition_type: 'sentiment_below', threshold_value: 1 };
const post = (body: unknown) => POST(new NextRequest('https://openpulse.test/api/alerts', {
  method: 'POST', body: JSON.stringify(body), headers: { authorization: 'Bearer x' } }));

describe('alert creation refuses unsafe webhooks before saving', () => {
  beforeEach(() => h.createAlert.mockClear());

  it.each(['http://example.org/h', 'https://169.254.169.254/x', 'https://localhost/h', 'https://10.0.0.1/h', 42])(
    'refuses %s', async (hook) => {
      const res = await post({ ...base, delivery_webhook: hook });
      expect(res.status).toBe(400);
      expect(h.createAlert).not.toHaveBeenCalled();
    });

  it('saves a public https webhook and an alert without one', async () => {
    expect((await post({ ...base, delivery_webhook: 'https://hooks.example.org/x' })).status).toBe(201);
    expect((await post(base)).status).toBe(201);
    expect(h.createAlert).toHaveBeenCalledTimes(2);
  });
});
