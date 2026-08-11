import { afterEach, describe, expect, it, vi } from 'vitest';
import { publicErrorResponse } from '@/lib/http/public-error';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('public error responses', () => {
  it('returns only the stable code and request id, never backend text', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const response = publicErrorResponse({
      scope: 'test/route',
      code: 'LOOKUP_FAILED',
      cause: Object.assign(new Error('relation private_table does not exist'), {
        code: '42P01',
      }),
    });

    expect(response.status).toBe(500);
    const payload = await response.json();
    expect(payload).toMatchObject({ success: false, error: 'LOOKUP_FAILED' });
    expect(payload.request_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(JSON.stringify(payload)).not.toContain('private_table');
    expect(response.headers.get('cache-control')).toBe('no-store');
  });
});
