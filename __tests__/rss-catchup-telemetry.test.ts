import { describe, expect, it } from 'vitest';
import { invokeRoute } from '@/azure/scheduler/src/lib/invoke-route';

describe('RSS catch-up scheduler telemetry', () => {
  const invoke = (fields: Record<string, unknown>) => invokeRoute({
    baseUrl: 'https://app.test',
    cronSecret: 'fixture',
    route: '/api/ingest/rss',
    invocationId: 'local-fixture',
    requireHealth: true,
    fetchImpl: async () => Response.json({ health: 'healthy', ...fields }),
  });

  it('carries the bounded catch-up window and state from the route', async () => {
    expect(await invoke({ catchup_state: 'incomplete', lookback_hours: 74, catchup_checkpoint_failures: 1 }))
      .toMatchObject({ catchupState: 'incomplete', aggregates: { lookback_hours: 74, catchup_checkpoint_failures: 1 } });
  });

  it('carries ignored probation feeds as a number', async () => {
    const result = await invoke({ catchup_state: 'complete', coverage_probation_ignored: 2 });
    expect(result.aggregates?.coverage_probation_ignored).toBe(2);
    const invalid = await invoke({ coverage_probation_ignored: '2' });
    expect(invalid.aggregates?.coverage_probation_ignored).toBeUndefined();
  });

  it('retains the known fallback state but drops arbitrary attempt labels and string hours', async () => {
    expect(await invoke({ catchup_state: 'history_read_failed', lookback_hours: 48 }))
      .toMatchObject({ catchupState: 'history_read_failed', aggregates: { lookback_hours: 48 } });
    const unsafe = await invoke({ catchup_state: 'arbitrary publisher text', lookback_hours: '48' });
    expect(unsafe.catchupState).toBeUndefined();
    expect(unsafe.aggregates?.lookback_hours).toBeUndefined();
  });
});
