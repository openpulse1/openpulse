import { describe, expect, it, vi } from 'vitest';
import { INSTITUTION_BODIES } from '../lib/entities/connectors/institutions';
import { sha256 } from '../lib/entities/non-parliament-evidence';
import { main, planInstitutionCapture, runInstitutionCapture } from '../scripts/capture-institutions';
import { robotsAllowsCapture } from '../scripts/lib/institution-robots';

const allTargets = Object.fromEntries(INSTITUTION_BODIES.map(body => [
  body.id, { leadership: '/' + body.id + '/leaders', appointment: '/' + body.id + '/notice' },
]));
type Fetcher = Parameters<typeof runInstitutionCapture>[2]['fetch'];

function replay(robotsByHost: Record<string, { body: Buffer; status: number }> = {}) {
  let time = 0;
  const events: Array<{ kind: 'fetch' | 'save'; url: string; time: number }> = [];
  const fetch: Fetcher = async (url, options) => {
    events.push({ kind: 'fetch', url, time });
    expect(options.userAgent).toBe('OpenPulse/1.0 (official document collection)');
    const target = new URL(url);
    const response = target.pathname === '/robots.txt'
      ? robotsByHost[target.hostname] ?? { body: Buffer.from('User-agent: *\nDisallow:\n'), status: 200 }
      : { body: Buffer.from(target.pathname), status: 200 };
    return { ...response, finalUrl: url, contentType: 'text/plain' };
  };
  const dependencies = {
    fetch,
    save: vi.fn(async (record: { sourceUrl: string; sourceSha256: string }, bytes: Buffer) => {
      expect(record.sourceSha256).toBe(sha256(bytes));
      events.push({ kind: 'save', url: record.sourceUrl, time });
    }),
    wait: vi.fn(async (ms: number) => { time += ms; }),
    now: () => new Date(0),
  };
  return { dependencies, events };
}

describe('institution capture plan', () => {
  it('reports the candidate hosts, selected requests and hard limit without fetching', async () => {
    const plan = planInstitutionCapture();
    expect(plan.hosts).toHaveLength(15);
    expect(plan.bodies).toHaveLength(18);
    expect(plan.bodies.every(body => body.domainStatus === 'unconfirmed' && body.status === 'leadership_path_pending')).toBe(true);
    expect(plan).toMatchObject({ maximumRequests: 51, selectedRequests: 0, hardCap: 54, minDelayMs: 2_000 });
    expect(planInstitutionCapture(allTargets).selectedRequests).toBe(51);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      await main(['plan']);
      expect(JSON.parse(log.mock.calls[0]![0])).toEqual(plan);
    } finally {
      log.mockRestore();
    }
  });

  it('refuses targets outside a candidate host and duplicate paths', () => {
    expect(() => planInstitutionCapture({ iec: { leadership: 'https://pa.org.za/members' } })).toThrow('INVALID_CAPTURE_TARGET');
    expect(() => planInstitutionCapture({ iec: { leadership: 'https://www.elections.org.za@elsewhere.test' } })).toThrow('INVALID_CAPTURE_TARGET');
    expect(() => planInstitutionCapture({ iec: { leadership: '/robots.txt' } })).toThrow('INVALID_CAPTURE_TARGET');
    expect(() => planInstitutionCapture({ iec: { leadership: '/leaders', appointment: '/leaders' } })).toThrow('DUPLICATE_CAPTURE_TARGET');
    expect(() => planInstitutionCapture({ typo: { leadership: '/leaders' } })).toThrow('INVALID_CAPTURE_PLAN');
  });

  it('requires exact confirmation before any request or archive write', async () => {
    const { dependencies, events } = replay();
    await expect(runInstitutionCapture(allTargets, 'YES', dependencies)).rejects.toThrow('CAPTURE_NOT_CONFIRMED');
    expect(events).toEqual([]);
  });

  it('saves raw robots first, shares hosts, and spaces all 51 requests out by two seconds', async () => {
    const { dependencies, events } = replay();
    const result = await runInstitutionCapture(allTargets, 'yes', dependencies);
    expect(result).toMatchObject({ requests: 51, gaps: [] });
    const savedRobots = new Set<string>();
    for (const event of events) {
      const url = new URL(event.url);
      if (url.pathname === '/robots.txt' && event.kind === 'save') savedRobots.add(url.hostname);
      if (url.pathname !== '/robots.txt' && event.kind === 'fetch') expect(savedRobots.has(url.hostname)).toBe(true);
    }
    const fetches = events.filter(event => event.kind === 'fetch');
    expect(new Set(fetches.filter(event => event.url.endsWith('/robots.txt')).map(event => event.url)).size).toBe(15);
    expect(fetches.filter(event => event.url.endsWith('/robots.txt'))).toHaveLength(15);
    expect(fetches.map(event => event.time)).toEqual(Array.from({ length: 51 }, (_, i) => i * 2_000));
    expect(dependencies.save).toHaveBeenCalledTimes(51);
  });

  it.each(['*', 'OpenPulse', 'GPTBot', 'ClaudeBot', 'anthropic-ai', 'Claude-Web', 'Google-Extended', 'PerplexityBot'])('records a host gap when %s is disallowed', async crawler => {
    const { dependencies, events } = replay({
      'www.saps.gov.za': { body: Buffer.from('User-agent: ' + crawler + '\nDisallow: /hawks/\n'), status: 200 },
    });
    const result = await runInstitutionCapture({
      saps: { leadership: '/leaders' }, dpci: { leadership: '/hawks/leaders' },
    }, 'yes', dependencies);
    expect(result.requests).toBe(1);
    expect(result.gaps.filter(item => item.reason === 'ROBOTS_BLOCKED').map(item => item.body)).toEqual(['saps', 'dpci']);
    expect(events.map(event => event.kind)).toEqual(['fetch', 'save']);
  });

  it.each([
    { body: Buffer.from('Moved'), status: 302 },
    { body: Buffer.from('<html>challenge</html>'), status: 200 },
    { body: Buffer.from('# malformed policy\nUser-agent:\nDisallow: /'), status: 200 },
  ])('archives an unusable robots response and leaves a gap', async robots => {
    const { dependencies, events } = replay({ 'www.elections.org.za': robots });
    const result = await runInstitutionCapture({ iec: { leadership: '/leaders' } }, 'yes', dependencies);
    expect(result.requests).toBe(1);
    expect(result.gaps[0]).toMatchObject({ body: 'iec', reason: 'ROBOTS_UNAVAILABLE' });
    expect(events.map(event => event.kind)).toEqual(['fetch', 'save']);
  });

  it('honours applicable longest matches with wildcards, anchor and equal-length Allows', () => {
    const raw = Buffer.from('User-agent: *\nDisallow: /leaders/*\nAllow: /leaders/index$\nDisallow: /same\nAllow: /same\n');
    expect(robotsAllowsCapture(raw, ['https://fixture.test/leaders/index', 'https://fixture.test/same'])).toBe(true);
    expect(robotsAllowsCapture(raw, ['https://fixture.test/leaders/index?private=1'])).toBe(false);
  });
});
