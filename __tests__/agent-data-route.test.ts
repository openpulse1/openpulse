import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  userId: 'user-1' as string | null,
  authError: null as Error | null,
  clientRow: {
    id: 'client-1',
    name: 'Client One',
    email: 'client@example.test',
    plan: 'monitor',
    entity_limit: 5,
    is_active: true,
    status: 'approved',
  } as Record<string, unknown> | null,
  clientLookupError: null as Record<string, unknown> | null,
  statusColumnMissing: false,
  serviceCreations: 0,
  serviceThrowAt: 0,
  rpcCalls: [] as Array<{ name: string; params?: Record<string, unknown> }>,
  deleteRpcError: null as Record<string, unknown> | null,
  retentionRpcError: null as Record<string, unknown> | null,
  retentionResult: { agent_queries: 2 } as Record<string, number>,
  cronAuthorized: true,
  activeEntities: [] as Array<{ id: string; name: string }>,
  events: [] as string[],
}));

vi.mock('@clerk/nextjs/server', () => ({
  auth: async () => {
    if (h.authError) throw h.authError;
    return { userId: h.userId };
  },
}));

vi.mock('@/lib/auth/cron', () => ({
  verifyCronSecret: () => h.cronAuthorized,
}));

vi.mock('@/lib/supabase/server', () => ({
  createServiceClient: () => {
    h.serviceCreations += 1;
    if (h.serviceThrowAt === h.serviceCreations) {
      throw new Error('sensitive connection detail');
    }

    return {
      rpc: async (name: string, params?: Record<string, unknown>) => {
        h.events.push(`rpc:${name}`);
        h.rpcCalls.push({ name, params });
        if (name === 'acquire_cron_execution') {
          const seconds = Number(params?.p_window_seconds ?? 86400);
          return { data: [{ out_outcome: 'acquired', out_execution_id: 'test',
            out_window: new Date(Math.floor(Date.now() / (seconds * 1000)) * seconds * 1000).toISOString(), out_attempt: 1 }], error: null };
        }
        if (name === 'complete_cron_execution') return { data: true, error: null };
        if (name === 'delete_client_agent_data') {
          return { data: null, error: h.deleteRpcError };
        }
        if (name === 'purge_expired_agent_data') {
          return { data: h.retentionResult, error: h.retentionRpcError };
        }
        return { data: null, error: null };
      },
      from: (table: string) => {
        h.events.push(`from:${table}`);
        let selected = '';
        const builder: Record<string, unknown> = {};
        builder.select = (columns: string) => {
          selected = columns;
          return builder;
        };
        for (const method of ['eq', 'gte', 'lte', 'lt', 'order', 'range', 'update', 'upsert']) {
          builder[method] = () => builder;
        }
        builder.maybeSingle = async () => {
          if (h.clientLookupError) return { data: null, error: h.clientLookupError };
          if (h.statusColumnMissing && selected.includes('status')) {
            return {
              data: null,
              error: { code: 'PGRST204', message: 'status column missing from schema cache' },
            };
          }
          return { data: table === 'clients' ? h.clientRow : null, error: null };
        };
        builder.then = (resolve: (value: unknown) => unknown, reject: (error: unknown) => unknown) => {
          const result = table === 'entities'
            ? { data: h.activeEntities, error: null }
            : { data: [], error: null, count: 0 };
          return Promise.resolve(result).then(resolve, reject);
        };
        return builder;
      },
    };
  },
}));

import type { NextRequest } from 'next/server';
import { DELETE as deleteAgentData } from '@/app/api/agent/data/route';
import {
  GET as runDailySnapshots,
  POST as postDailySnapshots,
} from '@/app/api/cron/daily-snapshots/route';

function deleteRequest(body: unknown, headers: Record<string, string> = {}): NextRequest {
  return new Request('http://localhost/api/agent/data', {
    method: 'DELETE',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  }) as unknown as NextRequest;
}

function cronRequest(): NextRequest {
  return new Request('http://localhost/api/cron/daily-snapshots', {
    headers: { authorization: 'Bearer test-secret' },
  }) as unknown as NextRequest;
}

const CONFIRMATION = { confirmation: 'DELETE MY AGENT DATA' };

beforeEach(() => {
  h.userId = 'user-1';
  h.authError = null;
  h.clientRow = {
    id: 'client-1',
    name: 'Client One',
    email: 'client@example.test',
    plan: 'monitor',
    entity_limit: 5,
    is_active: true,
    status: 'approved',
  };
  h.clientLookupError = null;
  h.statusColumnMissing = false;
  h.serviceCreations = 0;
  h.serviceThrowAt = 0;
  h.rpcCalls = [];
  h.deleteRpcError = null;
  h.retentionRpcError = null;
  h.retentionResult = { agent_queries: 2 };
  h.cronAuthorized = true;
  h.activeEntities = [];
  h.events = [];
  // Retention is opt-in. Every test starts with the flag absent so the
  // deployed-but-disabled state is the default the suite measures against.
  delete process.env.AGENT_RETENTION_PURGE_ENABLED;
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  delete process.env.AGENT_RETENTION_PURGE_ENABLED;
  vi.restoreAllMocks();
});

describe('DELETE /api/agent/data authorization', () => {
  it('denies a missing session before creating a service client', async () => {
    h.userId = null;

    const response = await deleteAgentData(deleteRequest(CONFIRMATION));

    expect(response.status).toBe(401);
    expect(h.serviceCreations).toBe(0);
    expect(h.rpcCalls).toEqual([]);
  });

  it('fails closed when the session lookup throws', async () => {
    h.authError = new Error('session unavailable');

    const response = await deleteAgentData(deleteRequest(CONFIRMATION));

    expect(response.status).toBe(401);
    expect(h.serviceCreations).toBe(0);
  });

  it('denies a user with no client row', async () => {
    h.clientRow = null;

    const response = await deleteAgentData(deleteRequest(CONFIRMATION));

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: 'ONBOARDING_REQUIRED' });
    expect(h.rpcCalls).toEqual([]);
  });

  it('denies a pending client before the deletion RPC', async () => {
    h.clientRow = { ...h.clientRow, status: 'pending' };

    const response = await deleteAgentData(deleteRequest(CONFIRMATION));

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: 'PENDING_APPROVAL' });
    expect(h.rpcCalls).toEqual([]);
  });

  it('denies an inactive client through the legacy schema fallback', async () => {
    h.statusColumnMissing = true;
    h.clientRow = { ...h.clientRow, status: undefined, is_active: false };

    const response = await deleteAgentData(deleteRequest(CONFIRMATION));

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: 'PENDING_APPROVAL' });
    expect(h.rpcCalls).toEqual([]);
  });

  it('fails closed on a client lookup error', async () => {
    h.clientLookupError = { code: 'XX000', message: 'private schema detail' };

    const response = await deleteAgentData(deleteRequest(CONFIRMATION));

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ error: 'AUTH_LOOKUP_FAILED' });
    expect(h.rpcCalls).toEqual([]);
  });
});

describe('DELETE /api/agent/data validation and tenant scope', () => {
  it('rejects an incorrect confirmation', async () => {
    const response = await deleteAgentData(
      deleteRequest({ confirmation: 'DELETE SOME DATA' })
    );

    expect(response.status).toBe(400);
    expect(h.rpcCalls).toEqual([]);
  });

  it('rejects request-supplied tenant identifiers and unknown fields', async () => {
    for (const extra of [
      { client_id: 'other-client' },
      { user_id: 'other-user' },
      { clerk_user_id: 'other-clerk-user' },
      { unexpected: true },
    ]) {
      h.rpcCalls = [];
      const response = await deleteAgentData(deleteRequest({ ...CONFIRMATION, ...extra }));
      expect(response.status).toBe(400);
      expect(h.rpcCalls).toEqual([]);
    }
  });

  it('rejects malformed JSON', async () => {
    const response = await deleteAgentData(deleteRequest('{not-json'));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'INVALID_JSON' });
    expect(h.rpcCalls).toEqual([]);
  });

  it('rejects an oversized body before the deletion RPC', async () => {
    const response = await deleteAgentData(
      deleteRequest(CONFIRMATION, { 'content-length': '5000' })
    );

    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toEqual({ error: 'REQUEST_TOO_LARGE' });
    expect(h.rpcCalls).toEqual([]);
  });

  it('calls the RPC with only the authenticated client identifier', async () => {
    const response = await deleteAgentData(deleteRequest(CONFIRMATION));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ success: true });
    expect(h.rpcCalls).toContainEqual({
      name: 'delete_client_agent_data',
      params: { p_client_id: 'client-1' },
    });
  });

  it('never returns a raw database error', async () => {
    h.deleteRpcError = {
      code: 'XX000',
      message: 'secret table and connection detail',
    };

    const response = await deleteAgentData(deleteRequest(CONFIRMATION));
    const body = await response.text();

    expect(response.status).toBe(500);
    expect(body).toBe('{"error":"DELETE_FAILED"}');
    expect(body).not.toContain('secret table');
  });

  it('returns a generic failure when service-client construction fails', async () => {
    h.serviceThrowAt = 2;

    const response = await deleteAgentData(deleteRequest(CONFIRMATION));

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ error: 'DELETE_FAILED' });
  });
});

describe('daily agent-data retention ordering', () => {
  it('rejects an invalid cron secret before creating a service client', async () => {
    h.cronAuthorized = false;

    const response = await runDailySnapshots(cronRequest());

    expect(response.status).toBe(401);
    expect(h.serviceCreations).toBe(0);
  });

  it('deletes nothing when the retention flag is unset', async () => {
    h.activeEntities = [{ id: 'entity-1', name: 'Entity One' }];

    const response = await runDailySnapshots(cronRequest());

    expect(response.status).toBe(200);
    expect(h.rpcCalls.filter((call) => call.name === 'purge_expired_agent_data')).toEqual([]);
    expect(h.events).toContain('from:entities');
  });

  it('reports a null retention result when the flag is unset', async () => {
    const response = await runDailySnapshots(cronRequest());

    await expect(response.json()).resolves.toMatchObject({
      entities_total: 0,
      snapshots_created: 0,
      health: 'healthy',
      retention: null,
    });
  });

  it.each(['false', 'TRUE', 'True', '1', 'yes', ''])(
    'deletes nothing when the retention flag is %o rather than exactly "true"',
    async (value) => {
      process.env.AGENT_RETENTION_PURGE_ENABLED = value;

      const response = await runDailySnapshots(cronRequest());

      expect(response.status).toBe(200);
      expect(h.rpcCalls.filter((call) => call.name === 'purge_expired_agent_data')).toEqual([]);
    }
  );

  it('runs retention before loading entities once the flag is enabled', async () => {
    process.env.AGENT_RETENTION_PURGE_ENABLED = 'true';
    h.activeEntities = [{ id: 'entity-1', name: 'Entity One' }];

    const response = await runDailySnapshots(cronRequest());

    expect(response.status).toBe(200);
    expect(h.events.indexOf('rpc:purge_expired_agent_data')).toBeLessThan(
      h.events.indexOf('from:entities')
    );
  });

  it('runs retention even when there are no active entities', async () => {
    process.env.AGENT_RETENTION_PURGE_ENABLED = 'true';

    const response = await runDailySnapshots(cronRequest());

    await expect(response.json()).resolves.toMatchObject({
      entities_total: 0,
      snapshots_created: 0,
      health: 'healthy',
      retention: { agent_queries: 2 },
    });
    expect(h.rpcCalls.filter((call) => call.name === 'purge_expired_agent_data')).toHaveLength(1);
  });

  it('fails visibly and performs no snapshot query when retention fails', async () => {
    process.env.AGENT_RETENTION_PURGE_ENABLED = 'true';
    h.retentionRpcError = { code: '42501', message: 'private function detail' };

    const response = await runDailySnapshots(cronRequest());
    const body = await response.text();

    expect(response.status).toBe(500);
    expect(JSON.parse(body)).toMatchObject({ error: 'JOB_RUN_FAILED' });
    expect(body).not.toContain('private function detail');
    expect(h.events).not.toContain('from:entities');
  });

  it('keeps POST aliased to the authenticated GET handler', () => {
    expect(postDailySnapshots).toBe(runDailySnapshots);
  });
});
