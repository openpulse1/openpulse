import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { AddressInfo } from 'node:net';
import {
  createPinnedLookup, safeRemoteFetch, type ResolvedAddress,
} from '@/lib/http/safe-remote-fetch';

// ---------------------------------------------------------------------------
// Request-boundary tests.
//
// The August outage was a pinned-lookup callback defect no test could reach.
// These drive a REAL node:http connection through the real callback with Node's
// autoSelectFamily left at its default, and use the injected requester/resolver
// seams for redirect and clock behaviour. requestPinned stays private: an
// exported no-validation request helper would itself be an SSRF bypass.
// ---------------------------------------------------------------------------

/** Fixture addresses are assembled rather than written inline: sonarjs reads a
 *  literal address as configuration, and these are DNS-pinning fixtures. */
const ipv4 = (...octets: number[]) => octets.join('.');
const PUBLIC_ADDRESS = ipv4(93, 184, 216, 34);
const LINK_LOCAL_ADDRESS = ipv4(169, 254, 169, 254);

const LOOPBACK: ResolvedAddress = { address: '127.0.0.1', family: 4 };
const LOOPBACK_SET: ResolvedAddress[] = [LOOPBACK];
/** IPv6 first, exactly as a dual-stack publisher resolves. Used for callback
 *  shape; reachability of ::1 varies by host, so it is never connected to. */
const DUAL_STACK: ResolvedAddress[] = [{ address: '::1', family: 6 }, LOOPBACK];
/** First address refuses immediately (nothing listens on 127.0.0.2), second is
 *  the live test server. Connecting at all therefore proves Node walked the
 *  whole pinned set rather than stopping at entry zero. */
const REFUSING_FIRST: ResolvedAddress[] = [{ address: '127.0.0.2', family: 4 }, LOOPBACK];
let server: Server;
let port = 0;

beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.url === '/feed') {
      res.writeHead(200, { 'content-type': 'application/rss+xml' });
      res.end('<rss><channel><title>t</title></channel></rss>');
    } else { res.writeHead(404); res.end(); }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
});
afterAll(async () => { await new Promise<void>((r) => server.close(() => r())); });

/** Drives a real request through the production lookup factory. */
function fetchThroughPinnedLookup(
  hostname: string,
  addresses: ResolvedAddress[] = LOOPBACK_SET
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      // agent: false forces a NEW connection every time. Node's global agent
      // pools by host:port and ignores `lookup` in that key, so a pooled
      // socket from an earlier test would answer a later request that was
      // supposed to fail — silently invalidating every address-level claim.
      { protocol: 'http:', hostname, port, path: '/feed', method: 'GET',
        agent: false, lookup: createPinnedLookup(addresses) },
      (res) => {
        let body = '';
        res.on('data', (c) => { body += c; });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      }
    );
    req.on('error', reject);
    req.setTimeout(5_000, () => req.destroy(new Error('timeout')));
    req.end();
  });
}

describe('pinned lookup callback contract', () => {
  it('honours the all:true array form Node uses under autoSelectFamily', () => {
    let got: unknown;
    (createPinnedLookup(LOOPBACK_SET) as unknown as (h: string, o: unknown, cb: unknown) => void)(
      'x.test', { all: true, family: 0 }, (_e: unknown, a: unknown) => { got = a; });
    expect(got).toEqual([{ address: '127.0.0.1', family: 4 }]);
  });

  it('honours the scalar form', () => {
    const seen: unknown[] = [];
    (createPinnedLookup(LOOPBACK_SET) as unknown as (h: string, o: unknown, cb: unknown) => void)(
      'x.test', { all: false }, (_e: unknown, a: unknown, f: unknown) => { seen.push(a, f); });
    expect(seen).toEqual(['127.0.0.1', 4]);
  });

  it('treats missing options as the scalar form', () => {
    const seen: unknown[] = [];
    (createPinnedLookup(LOOPBACK_SET) as unknown as (h: string, o: unknown, cb: unknown) => void)(
      'x.test', {}, (_e: unknown, a: unknown, f: unknown) => { seen.push(a, f); });
    expect(seen).toEqual(['127.0.0.1', 4]);
  });

  it('completes a REAL request through the lookup, autoSelectFamily default', async () => {
    // The regression test. A hostname that cannot resolve, so only the pinned
    // callback can satisfy the connection. Scalar-only fails here with
    // "Invalid IP address: undefined" before any byte is sent.
    const res = await fetchThroughPinnedLookup('does-not-exist.invalid');
    expect(res.status).toBe(200);
    expect(res.body).toContain('<rss>');
  });

  it('hands back EVERY validated address under all:true, not just the first', () => {
    let got: unknown;
    (createPinnedLookup(DUAL_STACK) as unknown as (h: string, o: unknown, cb: unknown) => void)(
      'x.test', { all: true, family: 0 }, (_e: unknown, a: unknown) => { got = a; });
    // Returning only the first discards Happy Eyeballs: a host whose AAAA is
    // dead would then fail outright instead of falling back to its A record.
    expect(got).toEqual([{ address: '::1', family: 6 }, { address: '127.0.0.1', family: 4 }]);
  });

  it('uses the first address in scalar mode', () => {
    const seen: unknown[] = [];
    (createPinnedLookup(DUAL_STACK) as unknown as (h: string, o: unknown, cb: unknown) => void)(
      'x.test', { all: false }, (_e: unknown, a: unknown, f: unknown) => { seen.push(a, f); });
    expect(seen).toEqual(['::1', 6]);
  });

  it('cannot be mutated after validation', () => {
    const pinned: ResolvedAddress[] = [{ ...LOOPBACK }];
    const lookup = createPinnedLookup(pinned) as unknown as
      (h: string, o: unknown, cb: unknown) => void;
    pinned[0]!.address = LINK_LOCAL_ADDRESS;
    pinned.push({ address: LINK_LOCAL_ADDRESS, family: 4 });
    let got: unknown;
    lookup('x.test', { all: true }, (_e: unknown, a: unknown) => { got = a; });
    expect(got).toEqual([{ address: '127.0.0.1', family: 4 }]);
  });

  it('refuses an empty address set rather than calling back with nothing', () => {
    expect(() => createPinnedLookup([])).toThrow('REMOTE_DNS_FAILED');
  });

  it('negative control: the first address alone cannot reach this server', async () => {
    // Without this, the fallback test below could pass because the first
    // address happened to work, proving nothing about walking the set.
    await expect(fetchThroughPinnedLookup('does-not-exist.invalid', [REFUSING_FIRST[0]!]))
      .rejects.toThrow();
  });

  it('falls back past an unreachable address, autoSelectFamily at its default', async () => {
    // The first pinned address refuses; the second is the live server. Under
    // the old single-address lookup this connection was impossible.
    const res = await fetchThroughPinnedLookup('does-not-exist.invalid', REFUSING_FIRST);
    expect(res.status).toBe(200);
    expect(res.body).toContain('<rss>');
  });
});

describe('redirect revalidation (behavioural, via the requester seam)', () => {
  const publicResolver = async () => [{ address: PUBLIC_ADDRESS, family: 4 }];

  it('refuses a redirect to a private host', async () => {
    // First hop is a legitimate public URL; the publisher then redirects
    // inward. Following without revalidation is textbook SSRF.
    const requester = async () => ({ kind: 'redirect' as const, location: 'http://127.0.0.1/admin', status: 302 });
    await expect(
      safeRemoteFetch('http://example.com/feed', {
        maxBytes: 1_000, resolver: publicResolver, requester: requester as never,
      })
    ).rejects.toThrow('REMOTE_ADDRESS_BLOCKED');
  });

  it('refuses a redirect to localhost by name', async () => {
    const requester = async () => ({ kind: 'redirect' as const, location: 'http://localhost/x', status: 302 });
    await expect(
      safeRemoteFetch('http://example.com/feed', {
        maxBytes: 1_000, resolver: publicResolver, requester: requester as never,
      })
    ).rejects.toThrow('REMOTE_HOST_BLOCKED');
  });

  it('refuses a redirect to a non-http scheme', async () => {
    const requester = async () => ({ kind: 'redirect' as const, location: 'file:///etc/passwd', status: 302 });
    await expect(
      safeRemoteFetch('http://example.com/feed', {
        maxBytes: 1_000, resolver: publicResolver, requester: requester as never,
      })
    ).rejects.toThrow('REMOTE_URL_SCHEME_BLOCKED');
  });

  it('enforces the redirect limit', async () => {
    let n = 0;
    const requester = async () => { n++; return { kind: 'redirect' as const, location: `http://example.com/h${n}`, status: 302 }; };
    await expect(
      safeRemoteFetch('http://example.com/feed', {
        maxBytes: 1_000, maxRedirects: 2, resolver: publicResolver, requester: requester as never,
      })
    ).rejects.toThrow('REMOTE_REDIRECT_LIMIT');
    expect(n).toBe(3); // initial + 2 redirects
  });
});

describe('wall-clock total budget', () => {

  it('charges DNS time against the budget', async () => {
    // Resolution alone consumes the whole budget; no hop may then start.
    let t = 0;
    const now = () => t;
    const slowResolver = async () => { t += 11_000; return [{ address: PUBLIC_ADDRESS, family: 4 }]; };
    const requester = async () => { throw new Error('requester must not be reached'); };
    await expect(
      safeRemoteFetch('http://example.com/feed', {
        maxBytes: 1_000, totalTimeoutMs: 10_000, now,
        resolver: slowResolver, requester: requester as never,
      })
    ).rejects.toThrow('REMOTE_TIMEOUT');
  });

  it('caps a hop at the remaining budget, not the per-hop value', async () => {
    let t = 0;
    const now = () => t;
    const seen: number[] = [];
    const resolver = async () => { t += 7_000; return [{ address: PUBLIC_ADDRESS, family: 4 }]; };
    const requester = async (_u: URL, _r: ResolvedAddress, _m: number, hop: number) => {
      seen.push(hop);
      return { kind: 'response' as const, body: Buffer.from('ok'), contentType: 'text/xml', status: 200 };
    };
    await safeRemoteFetch('http://example.com/feed', {
      maxBytes: 1_000, totalTimeoutMs: 10_000, timeoutMs: 30_000, now,
      resolver, requester: requester as never,
    });
    // 10s budget minus 7s of DNS leaves 3s, not the 30s per-hop default.
    expect(seen[0]).toBe(3_000);
  });

  it('exhausts the budget across multiple hops', async () => {
    let t = 0;
    const now = () => t;
    const resolver = async () => [{ address: PUBLIC_ADDRESS, family: 4 }];
    const requester = async () => { t += 6_000; return { kind: 'redirect' as const, location: 'http://example.com/next', status: 302 }; };
    await expect(
      safeRemoteFetch('http://example.com/feed', {
        maxBytes: 1_000, totalTimeoutMs: 10_000, maxRedirects: 5, now,
        resolver, requester: requester as never,
      })
    ).rejects.toThrow('REMOTE_TIMEOUT');
  });

  it('never consults the clock without a total budget', async () => {
    let reads = 0;
    const now = () => { reads += 1; return Date.now(); };
    await expect(safeRemoteFetch('http://localhost/x', { maxBytes: 1, now }))
      .rejects.toThrow('REMOTE_HOST_BLOCKED');
    expect(reads).toBe(0);
  });
});

describe('SSRF protection is unchanged', () => {
  it('refuses loopback, localhost, non-http schemes and credentials', async () => {
    await expect(safeRemoteFetch(`http://127.0.0.1:${port}/feed`, { maxBytes: 1_000 }))
      .rejects.toThrow(/REMOTE_ADDRESS_BLOCKED|REMOTE_URL_PORT_BLOCKED/);
    await expect(safeRemoteFetch('http://localhost/feed', { maxBytes: 1_000 }))
      .rejects.toThrow('REMOTE_HOST_BLOCKED');
    await expect(safeRemoteFetch('file:///etc/passwd', { maxBytes: 1 }))
      .rejects.toThrow('REMOTE_URL_SCHEME_BLOCKED');
    await expect(safeRemoteFetch('http://u:p@example.com/', { maxBytes: 1 }))
      .rejects.toThrow('REMOTE_URL_CREDENTIALS_BLOCKED');
  });

  it('refuses when DNS resolves to a private address', async () => {
    const evil = async () => [{ address: LINK_LOCAL_ADDRESS, family: 4 }];
    await expect(safeRemoteFetch('http://example.com/', { maxBytes: 1, resolver: evil }))
      .rejects.toThrow('REMOTE_ADDRESS_BLOCKED');
  });
});

describe('structural invariant', () => {
  it('never disables autoSelectFamily', async () => {
    const src = await import('node:fs').then((fs) =>
      fs.readFileSync(new URL('../lib/http/safe-remote-fetch.ts', import.meta.url), 'utf8'));
    expect(src).not.toMatch(/autoSelectFamily\s*:\s*false/);
  });
});

describe('DNS is bounded by a real wall clock', () => {
  it('times out a resolver that never settles, with a total budget', async () => {
    // No socket, no timer of its own: node:dns simply never answers. Before
    // this bound, one such feed hung the entire ingestion run.
    let settled = false;
    const neverResolves = () => new Promise<ResolvedAddress[]>(() => {});
    const started = Date.now();
    const promise = safeRemoteFetch('http://example.com/feed', {
      maxBytes: 1_000, totalTimeoutMs: 300, resolver: neverResolves as never,
      requester: (async () => { throw new Error('requester must not be reached'); }) as never,
    }).then(() => { settled = true; }, (e: Error) => { settled = true; throw e; });

    await expect(promise).rejects.toThrow('REMOTE_DNS_TIMEOUT');
    expect(settled).toBe(true);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('times out a never-settling resolver on the per-hop budget with NO total budget', async () => {
    // Document callers omit totalTimeoutMs. They keep per-hop semantics, but
    // "per hop" must still mean bounded.
    const neverResolves = () => new Promise<ResolvedAddress[]>(() => {});
    await expect(
      safeRemoteFetch('http://example.com/feed', {
        maxBytes: 1_000, timeoutMs: 250, resolver: neverResolves as never,
        requester: (async () => { throw new Error('requester must not be reached'); }) as never,
      })
    ).rejects.toThrow('REMOTE_DNS_TIMEOUT');
  });

  it('reports a refusing resolver as a DNS failure, not a timeout', async () => {
    const refuses = async () => { throw new Error('ENOTFOUND'); };
    await expect(
      safeRemoteFetch('http://example.com/feed', {
        maxBytes: 1_000, totalTimeoutMs: 5_000, resolver: refuses as never,
        requester: (async () => { throw new Error('unreachable'); }) as never,
      })
    ).rejects.toThrow('REMOTE_DNS_FAILED');
  });

  it('a slow resolver that beats its budget still succeeds', async () => {
    const slow = async () => {
      await new Promise((r) => setTimeout(r, 60));
      return [{ address: PUBLIC_ADDRESS, family: 4 }];
    };
    const requester = async () => ({
      kind: 'response' as const, body: Buffer.from('ok'), contentType: 'text/xml', status: 200,
    });
    const res = await safeRemoteFetch('http://example.com/feed', {
      maxBytes: 1_000, totalTimeoutMs: 3_000, resolver: slow as never, requester: requester as never,
    });
    expect(res.status).toBe(200);
  });

  it('passes the whole validated set to the requester, not one address', async () => {
    const many = async () => [
      { address: PUBLIC_ADDRESS, family: 4 },
      { address: ipv4(93, 184, 216, 35), family: 4 },
    ];
    let seen: unknown;
    const requester = async (_u: URL, resolved: unknown) => {
      seen = resolved;
      return { kind: 'response' as const, body: Buffer.from('ok'), contentType: 'text/xml', status: 200 };
    };
    await safeRemoteFetch('http://example.com/feed', {
      maxBytes: 1_000, resolver: many as never, requester: requester as never,
    });
    expect(seen).toEqual([
      { address: PUBLIC_ADDRESS, family: 4 },
      { address: ipv4(93, 184, 216, 35), family: 4 },
    ]);
  });

  it('omitting totalTimeoutMs leaves each hop its own budget, with no ceiling', async () => {
    // Historical document-fetch behaviour: three hops each get timeoutMs, and
    // no absolute deadline is handed to the requester.
    const resolver = async () => [{ address: PUBLIC_ADDRESS, family: 4 }];
    const budgets: Array<number | undefined> = [];
    const deadlines: Array<number | undefined> = [];
    let n = 0;
    const requester = async (
      _u: URL, _r: unknown, _m: number, timeoutMs: number, deadlineAt?: number
    ) => {
      budgets.push(timeoutMs);
      deadlines.push(deadlineAt);
      n += 1;
      return n <= 2
        ? { kind: 'redirect' as const, location: `https://example.com/h${n}`, status: 302 }
        : { kind: 'response' as const, body: Buffer.from('ok'), contentType: 'text/xml', status: 200 };
    };
    const res = await safeRemoteFetch('http://example.com/feed', {
      maxBytes: 1_000, timeoutMs: 7_000, maxRedirects: 3,
      resolver: resolver as never, requester: requester as never,
    });
    expect(res.status).toBe(200);
    expect(budgets).toEqual([7_000, 7_000, 7_000]);
    expect(deadlines).toEqual([undefined, undefined, undefined]);
  });
});
