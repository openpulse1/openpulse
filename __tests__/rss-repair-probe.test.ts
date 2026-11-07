import { describe, expect, it, vi } from 'vitest';
import repairs from '../docs/rss/feed-url-repairs.json';
import { main, probeRepair } from '../scripts/probe-rss-repairs';
import type { RssItem } from '../types';

const NOW = Date.parse('2026-09-05T00:00:00Z');
const item = (published_at: string | null): RssItem => ({
  title: 'Private test content', url: 'https://publisher.example/article',
  content: 'Must not appear in diagnostic output', author: null, published_at,
  source_feed_id: 'fixture', source_name: 'Fixture', source_tier: 2,
});

describe('read-only RSS repair probe', () => {
  it.each([[], ['--help'], ['--execute'], ['--probe', '--execute']])(
    'does not contact a publisher for arguments %j', async (...args) => {
      const probe = vi.fn();
      const write = vi.fn();
      await main(args, probe, write);
      expect(probe).not.toHaveBeenCalled();
      expect(write).toHaveBeenCalledOnce();
    },
  );

  it('rejects unknown arguments rather than interpreting them as execution approval', async () => {
    expect(await main(['--execute'], vi.fn(), vi.fn())).toBe(2);
  });

  it('uses the replacement endpoint and only returns aggregate publication metadata', async () => {
    const fetch = vi.fn().mockResolvedValue([
      item('2026-09-04T12:00:00Z'), item('2026-09-03T00:00:00Z'),
      item('2026-08-04T12:00:00Z'), item('2026-09-06T00:00:00Z'),
      item(null), item('invalid'),
    ]);
    const result = await probeRepair(repairs[0], fetch, () => NOW);
    expect(fetch).toHaveBeenCalledWith(expect.objectContaining({
      url: repairs[0].replacement_url, active: false, lifecycle_state: 'candidate',
    }));
    expect(result).toMatchObject({
      ok: true, items: 6, dated_items: 4, recent_items: 2, future_dated_items: 1,
    });
    expect(JSON.stringify(result)).not.toMatch(/Private test|Must not appear|publisher\.example/);
  });

  it('does not turn an empty or undated feed into fresh content', async () => {
    for (const items of [[], [item(null)]]) {
      const result = await probeRepair(repairs[0], vi.fn().mockResolvedValue(items), () => NOW);
      expect(result).toMatchObject({ ok: true, recent_items: 0, newest: null });
    }
  });

  it('sanitizes publisher and driver errors', async () => {
    const fetch = vi.fn().mockRejectedValue(new Error('RSS_HTTP_403 postgres://private:secret@host/db'));
    const result = await probeRepair(repairs[0], fetch, () => NOW);
    expect(result).toMatchObject({ ok: false, error_class: 'HTTP_403_FORBIDDEN' });
    expect(JSON.stringify(result)).not.toMatch(/postgres|secret|host/);
  });

  it('checks every replacement once and exits nonzero when one fails', async () => {
    const probe = vi.fn(async (repair: (typeof repairs)[number]) => probeRepair(
      repair,
      repair.key === 'herald' ? vi.fn().mockRejectedValue(new Error('RSS_HTTP_404')) : vi.fn().mockResolvedValue([]),
      () => NOW,
    ));
    const write = vi.fn();
    expect(await main(['--probe'], probe, write)).toBe(1);
    expect(probe.mock.calls.map(([repair]) => repair.key)).toEqual(['herald', 'dispatch']);
    expect(write).toHaveBeenCalledTimes(2);
  });
});
