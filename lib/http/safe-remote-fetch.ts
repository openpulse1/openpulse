import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { rootCertificates } from 'node:tls';
import { REMOTE_INTERMEDIATES } from './remote-intermediates';
import { isIP, type LookupFunction } from 'node:net';
import type { IncomingHttpHeaders } from 'node:http';

export const DEFAULT_REMOTE_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_REDIRECTS = 5;

export type ResolvedAddress = { address: string; family: number };
type Resolver = (
  hostname: string,
  options: { all: true; verbatim: true }
) => Promise<ResolvedAddress[]>;

export type SafeRemoteResponse = {
  body: Buffer;
  contentType: string;
  finalUrl: string;
  status: number;
  /** Present only for an unfollowed 3xx in manual redirect mode. */
  location?: string;
};

function parseIpv4(address: string): number[] | null {
  const parts = address.split('.');
  if (parts.length !== 4) return null;
  const octets = parts.map(Number);
  if (octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return null;
  return octets;
}

function ipv4IsPublic(address: string): boolean {
  const octets = parseIpv4(address);
  if (!octets) return false;
  const [a, b, c] = octets;

  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 0 && c === 0) return false;
  if (a === 192 && b === 0 && c === 2) return false;
  if (a === 192 && b === 88 && c === 99) return false;
  if (a === 192 && b === 168) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a === 198 && b === 51 && c === 100) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  if (a >= 224) return false;
  return true;
}

function expandIpv6(address: string): number[] | null {
  const zoneIndex = address.indexOf('%');
  const withoutZone = zoneIndex === -1 ? address : address.slice(0, zoneIndex);
  let normalized = withoutZone.toLowerCase();

  if (normalized.includes('.')) {
    const lastColon = normalized.lastIndexOf(':');
    const ipv4 = parseIpv4(normalized.slice(lastColon + 1));
    if (!ipv4) return null;
    normalized = `${normalized.slice(0, lastColon)}:${((ipv4[0] << 8) | ipv4[1]).toString(16)}:${((ipv4[2] << 8) | ipv4[3]).toString(16)}`;
  }

  const halves = normalized.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves[1] ? halves[1].split(':') : [];
  const missing = 8 - left.length - right.length;
  if ((halves.length === 1 && missing !== 0) || missing < 0) return null;
  const groups = [...left, ...Array(missing).fill('0'), ...right];
  if (groups.length !== 8) return null;

  const values = groups.map((group) => Number.parseInt(group || '0', 16));
  if (values.some((group) => !Number.isInteger(group) || group < 0 || group > 0xffff)) return null;
  return values;
}

function ipv6IsPublic(address: string): boolean {
  const groups = expandIpv6(address);
  if (!groups) return false;

  const [a, b] = groups;
  if (groups.every((group) => group === 0)) return false;
  if (groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1) return false;

  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
    return ipv4IsPublic(
      `${groups[6] >> 8}.${groups[6] & 0xff}.${groups[7] >> 8}.${groups[7] & 0xff}`
    );
  }

  if ((a & 0xfe00) === 0xfc00) return false;
  if ((a & 0xffc0) === 0xfe80 || (a & 0xffc0) === 0xfec0) return false;
  if ((a & 0xff00) === 0xff00) return false;
  if (a === 0x2001 && b === 0x0db8) return false;
  if (a === 0x2001 && [0x0000, 0x0002, 0x0010, 0x0020].includes(b)) return false;
  if (a === 0x2002) return false;

  return (a & 0xe000) === 0x2000;
}

export function isPublicIpAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return ipv4IsPublic(address);
  if (family === 6) return ipv6IsPublic(address);
  return false;
}

export function validateRemoteUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('REMOTE_URL_INVALID');
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('REMOTE_URL_SCHEME_BLOCKED');
  }
  if (url.username || url.password) throw new Error('REMOTE_URL_CREDENTIALS_BLOCKED');
  if (url.port && url.port !== '80' && url.port !== '443') {
    throw new Error('REMOTE_URL_PORT_BLOCKED');
  }

  const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal') ||
    hostname.endsWith('.home.arpa') ||
    hostname === 'metadata.google.internal'
  ) {
    throw new Error('REMOTE_HOST_BLOCKED');
  }
  if (isIP(hostname) && !isPublicIpAddress(hostname)) {
    throw new Error('REMOTE_ADDRESS_BLOCKED');
  }
  return url;
}

/** Races a promise against a wall clock. The loser's later settlement is
 *  absorbed, so a slow resolver cannot surface as an unhandled rejection. */
function withTimeout<T>(pending: Promise<T>, ms: number, code: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(code)), ms);
    pending.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (err: unknown) => { clearTimeout(timer); reject(err as Error); }
    );
  });
}

/**
 * Resolves and validates every address for a hostname.
 *
 * `timeoutMs` is a REAL wall-clock bound. node:dns has no deadline of its own,
 * so a nameserver that accepts the query and never answers used to hang the
 * whole ingestion run behind one feed — no socket, no timer, nothing to fire.
 */
export async function resolvePublicAddresses(
  hostname: string,
  resolver: Resolver = dnsLookup,
  timeoutMs?: number
): Promise<ResolvedAddress[]> {
  const normalized = hostname.replace(/^\[|\]$/g, '');
  if (isIP(normalized)) {
    if (!isPublicIpAddress(normalized)) throw new Error('REMOTE_ADDRESS_BLOCKED');
    return [{ address: normalized, family: isIP(normalized) }];
  }

  let addresses: ResolvedAddress[];
  try {
    const pending = resolver(normalized, { all: true, verbatim: true });
    addresses = timeoutMs === undefined
      ? await pending
      : await withTimeout(pending, Math.max(0, timeoutMs), 'REMOTE_DNS_TIMEOUT');
  } catch (err) {
    // A timeout is reported as itself: "the nameserver never answered" and
    // "the nameserver said no" are different operational facts.
    if (err instanceof Error && err.message === 'REMOTE_DNS_TIMEOUT') throw err;
    throw new Error('REMOTE_DNS_FAILED');
  }
  if (addresses.length === 0) throw new Error('REMOTE_DNS_FAILED');
  if (addresses.some((entry) => !isPublicIpAddress(entry.address))) {
    throw new Error('REMOTE_ADDRESS_BLOCKED');
  }
  return addresses;
}

function headerValue(headers: IncomingHttpHeaders, name: string): string {
  const value = headers[name];
  return Array.isArray(value) ? value[0] ?? '' : value ?? '';
}

type RequestResult =
  | { kind: 'redirect'; location: string; status: number }
  | { kind: 'response'; body: Buffer; contentType: string; status: number; location?: string };

/** Builds the DNS-pinning lookup passed to Node's http/https agent.
 *
 *  Node calls a custom lookup in TWO shapes and both must be honoured.
 *
 *  With autoSelectFamily enabled — the DEFAULT since Node v20.0.0 / v18.18.0 —
 *  net sets options.all = true and requires an ARRAY of {address, family}. The
 *  scalar-only form yields "Invalid IP address: undefined" before any request is
 *  sent, which is what silently killed the whole RSS fleet.
 *
 *  The fix must NOT be to disable autoSelectFamily: that would discard Happy
 *  Eyeballs dual-stack fallback to hide a callback bug.
 */
export function createPinnedLookup(resolved: ResolvedAddress[]): LookupFunction {
  if (resolved.length === 0) throw new Error('REMOTE_DNS_FAILED');
  // Copied so a caller cannot mutate the pinned set after validation.
  const pinned = resolved.map((entry) => ({ address: entry.address, family: entry.family }));
  return ((_hostname: string, options: unknown, callback: unknown) => {
    const wantsAll =
      typeof options === 'object' && options !== null && (options as { all?: boolean }).all === true;
    if (wantsAll) {
      // The COMPLETE validated set. Handing back only the first address
      // discards Happy Eyeballs fallback: a host whose AAAA is unreachable
      // then fails outright instead of retrying its A record. Every entry
      // here already passed the public-address gate.
      (callback as (e: null, a: ResolvedAddress[]) => void)(null, pinned.map((e) => ({ ...e })));
      return;
    }
    const first = pinned[0]!;
    (callback as (e: null, a: string, f: number) => void)(null, first.address, first.family);
  }) as unknown as LookupFunction;
}

function requestPinned(
  url: URL,
  resolved: ResolvedAddress[],
  maxBytes: number,
  timeoutMs: number,
  deadlineAt?: number,
  now: () => number = Date.now,
  userAgent = 'OpenPulse/1.0 (SA Sentiment Intelligence)',
  followRedirects = true
): Promise<RequestResult> {
  return new Promise((resolve, reject) => {
    const lookup = createPinnedLookup(resolved);
    // Absolute destruction timer. request.setTimeout is an IDLE timeout: a
    // server dribbling one byte at a time resets it forever and the hop never
    // ends. The wall-clock budget has to be enforced independently, and it
    // covers header wait, redirect handling and body reading alike.
    const hopBudget = deadlineAt === undefined
      ? timeoutMs
      : Math.max(0, Math.min(timeoutMs, deadlineAt - now()));
    let settled = false;
    const timers: ReturnType<typeof setTimeout>[] = [];
    const clearAll = () => {
      for (const t of timers) { clearTimeout(t); }
      timers.length = 0;
    };
    const failOnce = (err: Error) => {
      if (settled) return;
      settled = true;
      clearAll();
      try { request.destroy(); } catch { /* already destroyed */ }
      reject(err);
    };
    const settle = (value: RequestResult) => {
      if (settled) return;
      settled = true;
      clearAll();
      resolve(value);
    };
    timers.push(setTimeout(() => failOnce(new Error('REMOTE_TIMEOUT')), hopBudget));
    const transport = url.protocol === 'https:' ? httpsRequest : httpRequest;
    const request = transport(
      url,
      {
        method: 'GET',
        lookup,
        ...(url.protocol === 'https:' && REMOTE_INTERMEDIATES[url.hostname]
          ? { ca: [...rootCertificates, REMOTE_INTERMEDIATES[url.hostname]] } : {}),
        headers: {
          Accept: 'application/pdf, application/rss+xml, application/atom+xml, application/xml, text/xml, text/html;q=0.9, text/plain;q=0.8',
          'Accept-Encoding': 'identity',
          'User-Agent': userAgent,
        },
      },
      (response) => {
        const status = response.statusCode ?? 0;
        const location = headerValue(response.headers, 'location');
        if (followRedirects && [301, 302, 303, 307, 308].includes(status)) {
          response.resume();
          if (!location) {
            failOnce(new Error('REMOTE_REDIRECT_INVALID'));
            return;
          }
          settle({ kind: 'redirect', location, status });
          return;
        }

        const encoding = headerValue(response.headers, 'content-encoding').toLowerCase();
        if (encoding && encoding !== 'identity') {
          response.destroy();
          failOnce(new Error('REMOTE_ENCODING_BLOCKED'));
          return;
        }

        const declared = Number(headerValue(response.headers, 'content-length'));
        if (Number.isFinite(declared) && declared > maxBytes) {
          response.destroy();
          failOnce(new Error('REMOTE_RESPONSE_TOO_LARGE'));
          return;
        }

        const chunks: Buffer[] = [];
        let total = 0;
        response.on('data', (chunk: Buffer | string) => {
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += bytes.length;
          if (total > maxBytes) {
            response.destroy(new Error('REMOTE_RESPONSE_TOO_LARGE'));
            return;
          }
          chunks.push(bytes);
        });
        response.on('end', () => settle({
          kind: 'response',
          body: Buffer.concat(chunks, total),
          contentType: headerValue(response.headers, 'content-type').toLowerCase(),
          status,
          ...(location && status >= 300 && status < 400 ? { location } : {}),
        }));
        response.on('error', (e: Error) => failOnce(e));
      }
    );

    // Secondary idle timeout; the absolute timer above is the real bound.
    request.setTimeout(timeoutMs, () => failOnce(new Error('REMOTE_TIMEOUT')));
    request.on('error', (e: Error) => failOnce(e));
    request.end();
  });
}

function remoteRedirectLimit(mode: 'follow' | 'manual' | undefined, limit: number | undefined) {
  return mode === 'manual' ? 0 : limit ?? DEFAULT_MAX_REDIRECTS;
}

export async function safeRemoteFetch(
  value: string,
  options: {
    maxBytes: number;
    userAgent?: string;
    redirect?: 'follow' | 'manual';
    /** Per-hop socket timeout. */
    timeoutMs?: number;
    maxRedirects?: number;
    /** Ceiling across ALL redirect hops. Without it, timeoutMs is per hop, so a
     *  redirect chain costs (maxRedirects + 1) x timeoutMs — 180s at the
     *  defaults. Callers on a request budget must set this. Omitting it keeps
     *  the historical per-hop-only behaviour for existing document callers. */
    totalTimeoutMs?: number;
    now?: () => number;
    /** Test seams. Neither can bypass SSRF: validateRemoteUrl and the
     *  public-address gate run before and around them on every hop. */
    resolver?: Resolver;
    requester?: typeof requestPinned;
  }
): Promise<SafeRemoteResponse> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_REMOTE_TIMEOUT_MS;
  const maxRedirects = remoteRedirectLimit(options.redirect, options.maxRedirects);
  const now = options.now ?? Date.now;
  const resolver = options.resolver;
  const request = options.requester ?? requestPinned;
  const deadline = options.totalTimeoutMs === undefined ? null : now() + options.totalTimeoutMs;
  let url = validateRemoteUrl(value);

  for (let redirectCount = 0; redirectCount <= maxRedirects; redirectCount++) {
    if (deadline !== null && deadline - now() <= 0) throw new Error('REMOTE_TIMEOUT');

    // DNS is part of the wall clock. Resolving a slow or hostile nameserver
    // used to be free against the budget, so a "10 second" fetch could spend
    // far longer before a single byte moved.
    //
    // Without a total deadline the bound is the PER-HOP timeout, which leaves
    // the historical document-fetch model intact (each hop gets its own
    // budget, no ceiling across hops) while still refusing to hang forever.
    const dnsBudget = deadline === null
      ? timeoutMs
      : Math.max(0, Math.min(timeoutMs, deadline - now()));
    const addresses = await resolvePublicAddresses(url.hostname, resolver, dnsBudget);

    let hopTimeout = timeoutMs;
    if (deadline !== null) {
      // Recomputed AFTER DNS so resolution time is charged to the budget.
      const remaining = deadline - now();
      if (remaining <= 0) throw new Error('REMOTE_TIMEOUT');
      hopTimeout = Math.min(timeoutMs, remaining);
    }
    const result = await request(
      url, addresses, options.maxBytes, hopTimeout, deadline ?? undefined, now,
      options.userAgent, options.redirect !== 'manual'
    );

    if (result.kind === 'response') {
      return { ...result, finalUrl: url.toString() };
    }
    if (redirectCount === maxRedirects) throw new Error('REMOTE_REDIRECT_LIMIT');
    url = validateRemoteUrl(new URL(result.location, url).toString());
  }

  throw new Error('REMOTE_REDIRECT_LIMIT');
}
