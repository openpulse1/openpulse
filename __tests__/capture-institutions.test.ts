import { describe, expect, it, vi } from 'vitest';
import { INSTITUTION_BODIES } from '../lib/entities/connectors/institutions';
import { sha256 } from '../lib/entities/non-parliament-evidence';
import { main, planInstitutionCapture, planInstitutionDiscovery, planOfficeTermCapture, redirectTarget, runInstitutionCapture, runInstitutionDiscovery, runOfficeTermCapture } from '../scripts/capture-institutions';
import { robotsAllowsCapture } from '../scripts/lib/institution-robots';

const allTargets = Object.fromEntries(INSTITUTION_BODIES.map(body => [
  body.id, { leadership: '/' + body.id + '/leaders', appointment: '/' + body.id + '/notice' },
]));
type Fetcher = Parameters<typeof runInstitutionCapture>[2]['fetch'];

type ResponseFixture = { body: Buffer; status: number; location?: string };
function replay(robotsByHost: Record<string, ResponseFixture> = {}, pages: Record<string, ResponseFixture> = {}) {
  let time = 0;
  const events: Array<{ kind: 'fetch' | 'save'; url: string; time: number }> = [];
  const fetch: Fetcher = async (url, options) => {
    events.push({ kind: 'fetch', url, time });
    expect(options.userAgent).toBe('OpenPulse/1.0 (official document collection)');
    expect(options.redirect).toBe('manual');
    const target = new URL(url);
    const response = pages[url] ?? (target.pathname === '/robots.txt'
      ? robotsByHost[target.hostname] ?? { body: Buffer.from('User-agent: *\nDisallow:\n'), status: 200 }
      : { body: Buffer.from(target.pathname), status: 200 });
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
    // 17 hosts (15 body hosts plus the Presidency and Justice Ministry notice hosts) + 18 bodies × 2.
    expect(plan).toMatchObject({ maximumRequests: 53, selectedRequests: 0, hardCap: 54, minDelayMs: 2_000 });
    expect(planInstitutionCapture(allTargets).selectedRequests).toBe(51);
    expect(planInstitutionCapture({
      ...allTargets, iec: { ...allTargets.iec, appointment: 'https://www.thepresidency.gov.za/news/fixture' },
    }).selectedRequests).toBe(52);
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
    for (const appointment of [
      'https://www.gov.za/news/unapproved', 'https://www.thepresidency.gov.za/about/fixture',
      'https://outside.test/news/media-statements/fixture',
    ]) {
      expect(() => planInstitutionCapture({ iec: { leadership: '/leaders', appointment } })).toThrow('INVALID_CAPTURE_TARGET');
    }
  });

  it('counts and checks robots once per external appointment host', async () => {
    const cabinet = 'https://www.thepresidency.gov.za/news/fixture';
    const targets = {
      iec: { leadership: '/leadership', appointment: cabinet },
      saps: { leadership: '/leaders', appointment: 'https://www.thepresidency.gov.za/media-statements/fixture' },
      npa: { leadership: '/leaders', appointment: 'https://www.gov.za/news/media-statements/fixture' },
    };
    expect(planInstitutionCapture(targets)).toMatchObject({ selectedRequests: 11, selectedHosts: [
      'www.elections.org.za', 'www.thepresidency.gov.za', 'www.saps.gov.za', 'www.npa.gov.za', 'www.gov.za',
    ] });
    const { dependencies, events } = replay({
      'www.gov.za': { body: Buffer.from('User-agent: GPTBot\nDisallow: /news/\n'), status: 200 },
    });
    const result = await runInstitutionCapture(targets, 'yes', dependencies);
    const fetches = events.filter(event => event.kind === 'fetch').map(event => event.url);
    expect(result.requests).toBe(10);
    expect(fetches.filter(url => url === 'https://www.thepresidency.gov.za/robots.txt')).toHaveLength(1);
    expect(fetches.indexOf('https://www.thepresidency.gov.za/robots.txt')).toBeLessThan(fetches.indexOf(cabinet));
    expect(fetches).toContain('https://www.npa.gov.za/leaders');
    expect(fetches).not.toContain(targets.npa.appointment);
    expect(result.gaps).toContainEqual({ body: 'npa', host: 'www.gov.za', kind: 'robots', reason: 'ROBOTS_BLOCKED' });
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

  it.each([404, 410, 403, 503])('records robots status %i before deciding whether to proceed', async status => {
    const { dependencies, events } = replay({ 'www.elections.org.za': { body: Buffer.from('No policy'), status } });
    const result = await runInstitutionCapture({ iec: { leadership: '/leaders' } }, 'yes', dependencies);
    const absent = status === 404 || status === 410;
    expect(result.requests).toBe(absent ? 2 : 1);
    expect(result.records[0]?.robotsPolicy).toBe(absent ? 'robots_absent' : undefined);
    expect(events.map(event => event.kind)).toEqual(absent ? ['fetch', 'save', 'fetch', 'save'] : ['fetch', 'save']);
    expect(result.gaps.find(gap => gap.body === 'iec')?.reason).toBe(absent ? undefined : 'ROBOTS_UNAVAILABLE');
  });

  it('records a robots timeout and stays off the page', async () => {
    const { dependencies, events } = replay();
    const fetch = vi.fn<Fetcher>().mockRejectedValue(new Error('REMOTE_TIMEOUT'));
    const result = await runInstitutionCapture({ iec: { leadership: '/leaders' } }, 'yes', { ...dependencies, fetch });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(events).toEqual([]);
    expect(result.gaps.find(gap => gap.body === 'iec')?.reason).toBe('ROBOTS_UNAVAILABLE');
  });

  it('honours applicable longest matches with wildcards, anchor and equal-length Allows', () => {
    const raw = Buffer.from('User-agent: *\nDisallow: /leaders/*\nAllow: /leaders/index$\nDisallow: /same\nAllow: /same\n');
    expect(robotsAllowsCapture(raw, ['https://fixture.test/leaders/index', 'https://fixture.test/same'])).toBe(true);
    expect(robotsAllowsCapture(raw, ['https://fixture.test/leaders/index?private=1'])).toBe(false);
  });
});

describe('institution homepage discovery', () => {
  it('allows at most 30 paced requests and never follows a candidate link', async () => {
    const plan = planInstitutionDiscovery();
    expect(plan).toMatchObject({ hardCap: 30, maximumRequests: 30, minDelayMs: 2_000 });
    const home = 'https://www.saps.gov.za/';
    const legacyBoard = new URL('/board', home);
    legacyBoard.protocol = 'http:';
    const bytes = Buffer.from(
      '<base href="/navigation/"><nav><a href="our/leadership">Meet us</a><a href="/who-we-are">History</a>'
      + '<a href="/office">National Commissioner</a><a href="/profile">National Head</a>'
      + '<a href="/bureau">Divisional Commissioner</a><a href="/news">Media</a>'
      + '<a href="https://outside.test/executive">Outside board</a><a href="#team">Leadership</a>'
      + '<a href="/overview">About us</a><a href="/overview">About us</a>'
      + '<a href="' + legacyBoard.href + '">Board</a></nav>',
    );
    const { dependencies, events } = replay({}, { [home]: { body: bytes, status: 200 } });
    await expect(runInstitutionDiscovery('YES', dependencies)).rejects.toThrow('CAPTURE_NOT_CONFIRMED');
    expect(events).toEqual([]);
    const result = await runInstitutionDiscovery('yes', dependencies);
    expect(result).toMatchObject({ requests: 30, gaps: [] });
    const fetches = events.filter(event => event.kind === 'fetch');
    expect(fetches.map(event => event.url)).toEqual(plan.hosts.flatMap(host => ['https://' + host + '/robots.txt', 'https://' + host + '/']));
    expect(fetches.map(event => event.time)).toEqual(Array.from({ length: 30 }, (_, i) => i * 2_000));
    expect(dependencies.save).toHaveBeenCalledTimes(30);
    const links = result.candidates.find(body => body.body === 'dpci')?.links;
    expect(links?.map(link => link.href)).toEqual([
      home + 'navigation/our/leadership', home + 'who-we-are', home + 'office', home + 'profile',
      home + 'bureau', home + 'overview', legacyBoard.href,
    ]);
    expect(links?.every(link => link.sourceSha256 === sha256(bytes))).toBe(true);
    expect(links?.at(-2)).toEqual({ href: home + 'overview', anchorText: 'About us', sourceSha256: sha256(bytes) });
    expect(result.candidates.find(body => body.body === 'saps')?.links.map(link => link.href)).not.toContain(home + 'profile');
  });

  it('uses the homepage path for every crawler and records absent robots in discovery', async () => {
    const { dependencies, events } = replay({
      'www.saps.gov.za': { body: Buffer.from('User-agent: ClaudeBot\nDisallow: /$'), status: 200 },
      'www.elections.org.za': { body: Buffer.from('No robots here'), status: 410 },
      'www.npa.gov.za': { body: Buffer.from('Unavailable'), status: 503 },
    });
    const result = await runInstitutionDiscovery('yes', dependencies);
    expect(result.requests).toBe(28);
    expect(result.gaps.filter(gap => gap.reason === 'ROBOTS_BLOCKED').map(gap => gap.body)).toEqual([
      'saps', 'dpci', 'crime-intelligence',
    ]);
    expect(result.gaps.filter(gap => gap.reason === 'ROBOTS_UNAVAILABLE').map(gap => gap.body)).toEqual(['npa', 'idac']);
    expect(result.records.find(record => record.sourceUrl === 'https://www.elections.org.za/robots.txt')?.robotsPolicy).toBe('robots_absent');
    expect(events.some(event => event.kind === 'fetch' && event.url === 'https://www.elections.org.za/')).toBe(true);
  });

  it('follows a same-site robots redirect as a counted, archived request', async () => {
    const { dependencies, events } = replay({}, {
      'https://www.sahrc.org.za/robots.txt': { body: Buffer.from('Moved'), status: 301, location: 'https://sahrc.org.za/robots.txt' },
      'https://sahrc.org.za/robots.txt': { body: Buffer.from('User-agent: *\nDisallow: /private/\n'), status: 200 },
    });
    const result = await runInstitutionCapture({ sahrc: { leadership: '/leaders' } }, 'yes', dependencies);
    expect(result.gaps.filter(gap => gap.body === 'sahrc')).toEqual([]);
    expect(result.requests).toBe(3);
    expect(result.records[0]).toMatchObject({ status: 301, redirectTo: 'https://sahrc.org.za/robots.txt' });
    expect(events.filter(event => event.kind === 'fetch').map(event => event.url)).toEqual([
      'https://www.sahrc.org.za/robots.txt', 'https://sahrc.org.za/robots.txt', 'https://www.sahrc.org.za/leaders',
    ]);
    expect(events.filter(event => event.kind === 'fetch').map(event => event.time)).toEqual([0, 2_000, 4_000]);
  });

  it('never follows a redirect to another site or to plain HTTP', async () => {
    expect(redirectTarget('https://www.dcs.gov.za/robots.txt', 'https://evil.test/robots.txt')).toBeNull();
    const cleartext = new URL('https://www.dcs.gov.za/robots.txt');
    cleartext.protocol = 'http:';
    expect(redirectTarget('https://www.dcs.gov.za/robots.txt', cleartext.href)).toBeNull();
    expect(redirectTarget('https://www.dcs.gov.za/robots.txt', 'https://www.dcs.gov.za:8443/robots.txt')).toBeNull();
    expect(redirectTarget('https://www.dcs.gov.za/robots.txt', 'https://dcs.gov.za.evil.test/robots.txt')).toBeNull();
    expect(redirectTarget('https://www.dcs.gov.za/', '/')).toBeNull();
    expect(redirectTarget('https://www.treasury.gov.za/', '/home#top')).toBe('https://www.treasury.gov.za/home');
    const { dependencies, events } = replay({
      'www.dcs.gov.za': { body: Buffer.from('Moved'), status: 302, location: 'https://outside.test/robots.txt' },
    });
    const result = await runInstitutionCapture({ dcs: { leadership: '/leaders' } }, 'yes', dependencies);
    expect(result.requests).toBe(1);
    expect(result.gaps.find(gap => gap.body === 'dcs')).toMatchObject({ reason: 'ROBOTS_UNAVAILABLE' });
    expect(events.filter(event => event.kind === 'fetch')).toHaveLength(1);
  });

  it('turns a redirect hop past the request cap into a gap instead of aborting', async () => {
    const plan = planInstitutionDiscovery();
    const last = plan.hosts.at(-1)!;
    const { dependencies } = replay({}, {
      ['https://' + plan.hosts[0] + '/']: { body: Buffer.from('Moved'), status: 302, location: '/home' },
      ['https://' + last + '/']: { body: Buffer.from('Moved'), status: 302, location: '/home' },
    });
    const result = await runInstitutionDiscovery('yes', dependencies);
    expect(result.requests).toBe(30);
    expect(result.gaps).toContainEqual(expect.objectContaining({ host: last, kind: 'homepage', reason: 'CAPTURE_FAILED' }));
    expect(result.gaps.some(gap => gap.host === plan.hosts[0])).toBe(false);
  });

  it('reads a leading-wildcard rule instead of rejecting the policy', () => {
    const raw = Buffer.from('User-agent: *\r\nDisallow: /search/\r\nDisallow: *?s=\r\n');
    expect(robotsAllowsCapture(raw, ['https://www.sars.gov.za/'])).toBe(true);
    expect(robotsAllowsCapture(raw, ['https://www.sars.gov.za/?s=commissioner'])).toBe(false);
  });
});

describe('office term notice capture', () => {
  const cabinet = 'https://www.gov.za/news/speeches/fixture';
  const next = 'https://www.gov.za/news/media-statements/fixture';
  const appointment = 'https://www.justice.gov.za/m_statements/fixture.html';
  const file = { version: 'office-term-capture-v1', notices: [
    { kind: 'cabinet_notice', url: cabinet }, { kind: 'cabinet_notice', url: next },
    { kind: 'appointment_notice', body: 'npa', url: appointment },
  ] };

  it('counts each notice and one robots request per host, and refuses an oversized plan', () => {
    expect(planOfficeTermCapture(file)).toMatchObject({
      selectedHosts: ['www.gov.za', 'www.justice.gov.za'], selectedRequests: 5, hardCap: 54, minDelayMs: 2_000,
    });
    expect(() => planOfficeTermCapture({ ...file, notices: Array.from({ length: 54 }, (_, index) => ({
      kind: 'cabinet_notice', url: cabinet + '-' + index,
    })) })).toThrow('INVALID_SELECTED_REQUEST_COUNT');
    expect(() => planOfficeTermCapture({ ...file, notices: [{ kind: 'cabinet_notice', url: 'https://www.gov.za/leadership/x' }] }))
      .toThrow('INVALID_CAPTURE_TARGET');
  });

  it('requires typed yes, saves robots first, paces requests and retains the archive kinds', async () => {
    const { dependencies, events } = replay();
    await expect(runOfficeTermCapture(file, 'YES', dependencies)).rejects.toThrow('CAPTURE_NOT_CONFIRMED');
    expect(events).toEqual([]);
    const result = await runOfficeTermCapture(file, 'yes', dependencies);
    expect(result.requests).toBe(5);
    expect(result.records.map(record => [record.kind, record.body])).toEqual([
      ['robots', null], ['cabinet_notice', null], ['cabinet_notice', null], ['robots', null], ['appointment_notice', 'npa'],
    ]);
    expect(events.filter(event => event.kind === 'fetch').map(event => event.time)).toEqual([0, 2000, 4000, 6000, 8000]);
  });

  it('rechecks robots and notice scope on redirects, even when the initial target is permitted', async () => {
    const blocked = 'https://www.gov.za/news/media-statements/blocked';
    const { dependencies, events } = replay({
      'www.gov.za': { status: 200, body: Buffer.from('User-agent: GPTBot\nDisallow: /news/media-statements/blocked\n') },
    }, {
      [cabinet]: { status: 302, location: blocked, body: Buffer.alloc(0) },
      [next]: { status: 302, location: 'https://gov.za/news/speeches/unverified', body: Buffer.alloc(0) },
    });
    const result = await runOfficeTermCapture(file, 'yes', dependencies);
    expect(result.gaps).toEqual([
      { url: cabinet, reason: 'CAPTURE_FAILED' }, { url: next, reason: 'CAPTURE_FAILED' },
    ]);
    expect(events.filter(event => event.kind === 'fetch').map(event => event.url)).toEqual([
      'https://www.gov.za/robots.txt', cabinet, next, 'https://www.justice.gov.za/robots.txt', appointment,
    ]);
  });
});
