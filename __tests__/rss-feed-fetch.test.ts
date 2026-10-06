import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ---------------------------------------------------------------------------
// fetchFeed's request contract and persistArticlesBulk's batch behaviour.
//
// These exist because the surrounding capacity and health work is only true if
// fetchFeed ACTUALLY narrows the request budget and ACTUALLY turns a non-2xx
// response into a classifiable error. Asserting that by reading the source is
// not a test: a mutation removing either option leaves a green suite.
// ---------------------------------------------------------------------------

const h = vi.hoisted(() => ({
  calls: [] as Array<{ url: string; options: Record<string, unknown> }>,
  response: { status: 200, body: Buffer.from(''), url: '', headers: {} as Record<string, string> },
  fetch: vi.fn(),
}));

vi.mock('@/lib/http/safe-remote-fetch', () => ({
  safeRemoteFetch: async (url: string, options: Record<string, unknown>) => {
    h.calls.push({ url, options });
    return h.fetch(url, options);
  },
}));

import { fetchFeed, persistArticlesBulk, generateUrlHash } from '@/lib/ingestion/rss';
import { classifyFetchError } from '@/lib/ingestion/feed-health';
import {
  RSS_MAX_BYTES, FEED_TOTAL_TIMEOUT_MS, FEED_MAX_REDIRECTS,
} from '@/lib/ingestion/rss-run';
import type { RssFeed, RssItem } from '@/types';

const feed = {
  id: '00000000-0000-0000-0000-000000000001',
  name: 'Test publisher', url: 'https://publisher.example/rss',
  source_tier: 1, active: true, error_count: 0,
} as unknown as RssFeed;

/** Default insert behaviour: the database accepts every row. */
const allInserted = (rows: Record<string, unknown>[]) => rows.map((r) => ({ url_hash: r.url_hash }));

const FEED_XML = `<?xml version="1.0"?><rss version="2.0"><channel>
  <title>Test</title>
  <item><title>Parliament debate</title><link>https://publisher.example/a1</link>
        <description>The ANC responded.</description>
        <pubDate>Mon, 01 Sep 2026 09:00:00 GMT</pubDate></item>
</channel></rss>`;

const ok = (xml = FEED_XML) => {
  h.response = {
    status: 200, body: Buffer.from(xml, 'utf8'),
    url: feed.url, headers: { 'content-type': 'application/rss+xml' },
  };
};

beforeEach(() => {
  h.calls = []; ok(); h.fetch.mockReset(); h.fetch.mockImplementation(async () => h.response);
});
afterEach(() => { vi.useRealTimers(); });

describe('fetchFeed request contract', () => {
  it('caps the response size, the total budget AND the redirect hops', async () => {
    vi.useFakeTimers();
    await fetchFeed(feed);
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]!.url).toBe(feed.url);
    // Each is load-bearing. Without totalTimeoutMs one feed inherits a
    // 30s-per-hop, 5-redirect default: 180s worst case, over half the route.
    expect(h.calls[0]!.options).toMatchObject({
      maxBytes: RSS_MAX_BYTES,
      totalTimeoutMs: FEED_TOTAL_TIMEOUT_MS,
      maxRedirects: FEED_MAX_REDIRECTS,
    });
  });

  it('bounds one feed to a budget the whole fleet can afford', () => {
    // The route's usable window, and what a single feed may take out of it.
    const usable = 240_000 - 20_000;
    expect(FEED_TOTAL_TIMEOUT_MS).toBeLessThanOrEqual(usable / 20);
    expect(FEED_MAX_REDIRECTS).toBeLessThan(5);
  });

  it('parses items from a 2xx response', async () => {
    const items = await fetchFeed(feed);
    expect(items).toHaveLength(1);
    expect(items[0]!.url).toBe('https://publisher.example/a1');
    expect(items[0]!.source_feed_id).toBe(feed.id);
  });

  it('drops items with no link rather than storing an empty URL', async () => {
    ok(`<?xml version="1.0"?><rss version="2.0"><channel><title>T</title>
      <item><title>No link</title></item>
      <item><title>Has link</title><link>https://publisher.example/a2</link></item>
    </channel></rss>`);
    const items = await fetchFeed(feed);
    expect(items.map((i) => i.url)).toEqual(['https://publisher.example/a2']);
  });
});

describe('fetchFeed turns HTTP status into a classifiable error', () => {
  const cases: Array<[number, string]> = [
    [403, 'HTTP_403_FORBIDDEN'],
    [404, 'HTTP_404_GONE'],
    [410, 'HTTP_404_GONE'],
    [429, 'HTTP_429_THROTTLED'],
    [500, 'HTTP_5XX_SERVER'],
    [503, 'HTTP_5XX_SERVER'],
    [418, 'HTTP_4XX_CLIENT'],
  ];

  for (const [status, expected] of cases) {
    it(`throws RSS_HTTP_${status} and classifies it as ${expected}`, async () => {
      h.response = { status, body: Buffer.from('<html>error</html>'), url: feed.url, headers: {} };
      await expect(fetchFeed(feed)).rejects.toThrow(`RSS_HTTP_${status}`);
      const err = await fetchFeed(feed).catch((e) => e);
      expect(classifyFetchError(err)).toBe(expected);
    });
  }

  it('never attempts to parse a non-2xx body as a feed', async () => {
    // A 404 HTML page parsed as XML produced a parse error before, which the
    // taxonomy then blamed on the publisher's feed format.
    h.response = { status: 404, body: Buffer.from('<html><body>Not found'), url: feed.url, headers: {} };
    const err = await fetchFeed(feed).catch((e) => e);
    expect(classifyFetchError(err)).toBe('HTTP_404_GONE');
    expect(classifyFetchError(err)).not.toBe('XML_PARSE_FAILURE');
  });

  it('treats a 3xx that reached the caller as a failure, not content', async () => {
    h.response = { status: 302, body: Buffer.from(''), url: feed.url, headers: {} };
    await expect(fetchFeed(feed)).rejects.toThrow('RSS_HTTP_302');
  });

  it('accepts the whole 2xx range', async () => {
    for (const status of [200, 203, 226]) {
      h.response = { status, body: Buffer.from(FEED_XML), url: feed.url, headers: {} };
      await expect(fetchFeed(feed)).resolves.toHaveLength(1);
    }
  });
});

describe('HTTP 200 non-feed responses', () => {
  it('identifies the publisher challenge without exposing its body', async () => {
    ok('<html><head><script src="/_Incapsula_Resource?private-token"></script></head><body></body></html>');
    const error = await fetchFeed(feed).catch((e) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe('RSS_ACCESS_CHALLENGE');
    expect(classifyFetchError(error)).toBe('SOURCE_ACCESS_CHALLENGE');
  });

  it('rejects an ordinary HTML landing page as non-feed content', async () => {
    ok('<!DOCTYPE html><html><body>News homepage</body></html>');
    const error = await fetchFeed(feed).catch((e) => e);
    expect(classifyFetchError(error)).toBe('NON_FEED_RESPONSE');
  });

  it('does not confuse feed article text about Incapsula with a challenge', async () => {
    ok(FEED_XML.replace('The ANC responded.', 'The ANC discussed /_Incapsula_Resource and access problems.'));
    await expect(fetchFeed(feed)).resolves.toHaveLength(1);
  });
});

describe('transient RSS recovery stays within one feed budget', () => {
  it.each([500, 502, 503, 504])('recovers from HTTP %s on one retry', async status => {
    h.fetch.mockResolvedValueOnce({ ...h.response, status });
    const items = await fetchFeed(feed);
    expect(items).toHaveLength(1);
    expect(h.calls).toHaveLength(2);
  });

  it.each(['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'ESOCKETTIMEDOUT', 'ENETUNREACH'])('recovers from %s without hiding permanent failures', async code => {
    h.fetch.mockRejectedValueOnce(Object.assign(new Error('connection failed'), { code }));
    await expect(fetchFeed(feed)).resolves.toHaveLength(1);
    expect(h.calls).toHaveLength(2);
  });

  it('recovers from combined address-family failures within the original deadline', async () => {
    vi.useFakeTimers();
    h.fetch.mockImplementationOnce(async () => {
      vi.advanceTimersByTime(2_700);
      throw new AggregateError([
        Object.assign(new Error(''), { code: 'ENETUNREACH' }),
        Object.assign(new Error(''), { code: 'ETIMEDOUT' }),
      ]);
    });
    await expect(fetchFeed(feed)).resolves.toHaveLength(1);
    expect(h.calls.map(call => call.options.totalTimeoutMs)).toEqual([10_000, 7_300]);
  });

  it('reports persistent combined connection failures after the bounded retry', async () => {
    h.fetch.mockRejectedValue(new AggregateError([
      Object.assign(new Error(''), { code: 'ENETUNREACH' }),
      Object.assign(new Error(''), { code: 'ETIMEDOUT' }),
    ]));
    const error = await fetchFeed(feed).catch(error => error);
    expect(classifyFetchError(error)).toBe('TIMEOUT');
    expect(h.calls).toHaveLength(2);
  });

  it.each(['CERT_HAS_EXPIRED', 'REMOTE_ADDRESS_BLOCKED', 'application fault'])('does not retry combined errors containing %s', async message => {
    h.fetch.mockRejectedValue(new AggregateError([new Error(message), Object.assign(new Error(''), { code: 'ECONNRESET' })]));
    await expect(fetchFeed(feed)).rejects.toThrow();
    expect(h.calls).toHaveLength(1);
  });

  it('gives the retry only the time left after the first attempt', async () => {
    vi.useFakeTimers();
    h.fetch.mockImplementationOnce(async () => {
      vi.advanceTimersByTime(6_000);
      return { ...h.response, status: 503 };
    });
    await expect(fetchFeed(feed)).resolves.toHaveLength(1);
    expect(h.calls.map(call => call.options.totalTimeoutMs)).toEqual([10_000, 4_000]);
    for (const { options } of h.calls) expect(options).toMatchObject({ maxBytes: RSS_MAX_BYTES, maxRedirects: FEED_MAX_REDIRECTS });
  });

  it('does not open another connection once the original budget is spent', async () => {
    vi.useFakeTimers();
    h.fetch.mockImplementationOnce(async () => {
      vi.advanceTimersByTime(FEED_TOTAL_TIMEOUT_MS);
      throw Object.assign(new Error('socket closed'), { code: 'ECONNRESET' });
    });
    const error = await fetchFeed(feed).catch(error => error);
    expect(classifyFetchError(error)).toBe('CONNECTION_RESET');
    expect(h.calls).toHaveLength(1);
  });

  it('stops after two failed attempts and preserves the last error class', async () => {
    h.fetch.mockRejectedValueOnce(Object.assign(new Error('reset'), { code: 'ECONNRESET' }));
    h.response.status = 503;
    const error = await fetchFeed(feed).catch(error => error);
    expect(classifyFetchError(error)).toBe('HTTP_5XX_SERVER');
    expect(h.calls).toHaveLength(2);
  });

  it.each([403, 404, 410, 429, 501, 505])('does not retry HTTP %s', async status => {
    h.response.status = status;
    await expect(fetchFeed(feed)).rejects.toThrow(`RSS_HTTP_${status}`);
    expect(h.calls).toHaveLength(1);
  });

  it.each(['REMOTE_TIMEOUT', 'REMOTE_DNS_FAILED', 'REMOTE_HOST_BLOCKED', 'REMOTE_ADDRESS_BLOCKED',
    'REMOTE_RESPONSE_TOO_LARGE', 'REMOTE_REDIRECT_LIMIT', 'certificate has expired'])('does not retry %s', async message => {
    h.fetch.mockRejectedValue(new Error(message));
    await expect(fetchFeed(feed)).rejects.toThrow(message);
    expect(h.calls).toHaveLength(1);
  });

  it.each(['<html>Access challenge</html>', '<rss><broken>'])('does not retry non-feed or malformed content', async body => {
    ok(body);
    await expect(fetchFeed(feed)).rejects.toThrow();
    expect(h.calls).toHaveLength(1);
  });
});

describe('persistArticlesBulk batch behaviour', () => {
  const article = (n: number): RssItem => ({
    title: `Parliament debate ${n}`,
    url: `https://publisher.example/a${n}`,
    content: 'The ANC and DA responded in parliament today.',
    author: null, published_at: new Date().toISOString(),
    source_feed_id: feed.id, source_name: feed.name, source_tier: 1,
  });

  const fakeSupabase = (inserted: (rows: Record<string, unknown>[]) => Record<string, unknown>[]) => {
    const upserts: Record<string, unknown>[][] = [];
    const client = {
      from: () => ({
        upsert: (rows: Record<string, unknown>[]) => {
          upserts.push(rows);
          return { select: async () => ({ data: inserted(rows), error: null }) };
        },
      }),
    };
    return { client, upserts };
  };


  it('collapses a URL repeated inside one feed into a single row', async () => {
    // A repeated url_hash in one insert fails the ENTIRE batch on the unique
    // constraint, so a publisher repeating a link would lose the whole feed.
    const dup = article(1);
    const { client, upserts } = fakeSupabase(allInserted);
    const result = await persistArticlesBulk(
      [dup, article(2), { ...dup }], feed.id, client as never,
      { findExisting: async () => new Set<string>() }
    );
    expect(upserts).toHaveLength(1);
    expect(upserts[0]).toHaveLength(2);
    const hashes = upserts[0]!.map((r) => r.url_hash);
    expect(new Set(hashes).size).toBe(2);
    expect(result.saved).toBe(2);
    expect(result.duplicates).toBe(1);
  });

  it('asks for existence once with every hash, not once per item', async () => {
    const asked: string[][] = [];
    const { client } = fakeSupabase(allInserted);
    await persistArticlesBulk(
      [article(1), article(2), article(3)], feed.id, client as never,
      { findExisting: async (hashes) => { asked.push(hashes); return new Set<string>(); } }
    );
    expect(asked).toHaveLength(1);
    expect(asked[0]).toHaveLength(3);
  });

  it('counts a row the database refused to insert as a duplicate, not a save', async () => {
    // ignoreDuplicates means a racing writer's row is preserved and simply
    // absent from the returned set.
    const items = [article(1), article(2)];
    const keep = generateUrlHash(items[0]!.url);
    const { client } = fakeSupabase((rows) =>
      rows.filter((r) => r.url_hash === keep).map((r) => ({ url_hash: r.url_hash })));
    const result = await persistArticlesBulk(
      items, feed.id, client as never, { findExisting: async () => new Set<string>() }
    );
    expect(result.saved).toBe(1);
    expect(result.duplicates).toBe(1);
    expect(result.savedItems).toHaveLength(1);
  });

  it('carries discards through without inventing saves', async () => {
    const { client, upserts } = fakeSupabase(allInserted);
    const result = await persistArticlesBulk(
      [], feed.id, client as never,
      { findExisting: async () => new Set<string>(), alreadyDiscarded: 4 }
    );
    expect(result).toMatchObject({ saved: 0, duplicates: 0, discarded: 4 });
    expect(upserts).toHaveLength(0);
  });

  it('treats a unique-violation on the whole batch as duplicates, not a crash', async () => {
    const client = {
      from: () => ({
        upsert: () => ({ select: async () => ({ data: null, error: { code: '23505' } }) }),
      }),
    };
    const result = await persistArticlesBulk(
      [article(1), article(2)], feed.id, client as never,
      { findExisting: async () => new Set<string>() }
    );
    expect(result.saved).toBe(0);
    expect(result.duplicates).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// Classification carried by the storing write.
// ---------------------------------------------------------------------------

describe('persistArticlesBulk classification accounting', () => {
  const article = (n: number): RssItem => ({
    title: `ANC statement ${n}`,
    url: `https://publisher.example/c${n}`,
    content: 'The ANC responded in parliament today.',
    author: null, published_at: new Date().toISOString(),
    source_feed_id: feed.id, source_name: feed.name, source_tier: 1,
  });

  const fakeSupabase = (accept: (rows: Record<string, unknown>[]) => Record<string, unknown>[] = allInserted) => {
    const upserts: Record<string, unknown>[][] = [];
    const upsert = (rows: Record<string, unknown>[]) => {
      upserts.push(rows);
      const data = accept(rows);
      return { select: async () => ({ data, error: null }) };
    };
    return { client: { from: () => ({ upsert }) }, upserts };
  };

  const classification = {
    entity_mentions: [{ entity_id: 'e1', sentiment_score: 0, confidence: 0.3 }],
    classifier_stage: 'keyword' as const,
    classifier_confidence: 0.3,
    model_used: 'keyword-v1',
    province_tags: ['Gauteng'],
  };

  it('writes the classification into the insert, not a follow-up update', async () => {
    const { client, upserts } = fakeSupabase();
    const result = await persistArticlesBulk(
      [article(1), article(2)], feed.id, client as never,
      { classify: () => classification }
    );
    expect(upserts).toHaveLength(1);
    for (const row of upserts[0]!) {
      expect(row.entity_mentions).toEqual(classification.entity_mentions);
      expect(row.classifier_stage).toBe('keyword');
      expect(row.province_tags).toEqual(['Gauteng']);
    }
    expect(result).toMatchObject({ saved: 2, classified: 2, classificationPending: 0, classificationErrors: 0 });
  });

  it('stores unclassified articles as unprocessed when no classifier is supplied', async () => {
    const { client, upserts } = fakeSupabase();
    const result = await persistArticlesBulk([article(1)], feed.id, client as never, {});
    expect(upserts[0]![0]!.classifier_stage).toBe('unprocessed');
    expect(upserts[0]![0]!.entity_mentions).toEqual([]);
    expect(result).toMatchObject({ saved: 1, classified: 0, classificationPending: 1 });
  });

  it('a throwing classifier costs one article, not the batch', async () => {
    const { client, upserts } = fakeSupabase();
    const result = await persistArticlesBulk(
      [article(1), article(2), article(3)], feed.id, client as never,
      {
        classify: (item) => {
          if (item.url.endsWith('c2')) throw new Error('boom: The ANC responded in parliament');
          return classification;
        },
      }
    );
    expect(upserts[0]).toHaveLength(3);          // all three still stored
    expect(result).toMatchObject({ saved: 3, classified: 2, classificationErrors: 1, classificationPending: 1 });
  });

  it('skips the per-feed existence query when the run already resolved it', async () => {
    let asked = 0;
    const { client } = fakeSupabase();
    await persistArticlesBulk([article(1)], feed.id, client as never, {});
    expect(asked).toBe(0);
    // And still honours findExisting when a caller does supply it.
    await persistArticlesBulk([article(1)], feed.id, client as never, {
      findExisting: async () => { asked += 1; return new Set<string>(); },
    });
    expect(asked).toBe(1);
  });

  it('does not count a classification for a row the database refused', async () => {
    const { client, upserts } = fakeSupabase(() => []);   // every row refused
    const result = await persistArticlesBulk(
      [article(1)], feed.id, client as never, { classify: () => classification }
    );
    expect(upserts[0]).toHaveLength(1);
    expect(result).toMatchObject({ saved: 0, duplicates: 1, classified: 0, classificationPending: 0 });
  });
});
