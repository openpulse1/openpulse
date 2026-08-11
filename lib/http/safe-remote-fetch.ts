import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import type { IncomingHttpHeaders } from 'node:http';

export const DEFAULT_REMOTE_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_REDIRECTS = 5;

type ResolvedAddress = { address: string; family: number };
type Resolver = (
  hostname: string,
  options: { all: true; verbatim: true }
) => Promise<ResolvedAddress[]>;

export type SafeRemoteResponse = {
  body: Buffer;
  contentType: string;
  finalUrl: string;
  status: number;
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

export async function resolvePublicAddresses(
  hostname: string,
  resolver: Resolver = dnsLookup
): Promise<ResolvedAddress[]> {
  const normalized = hostname.replace(/^\[|\]$/g, '');
  if (isIP(normalized)) {
    if (!isPublicIpAddress(normalized)) throw new Error('REMOTE_ADDRESS_BLOCKED');
    return [{ address: normalized, family: isIP(normalized) }];
  }

  let addresses: ResolvedAddress[];
  try {
    addresses = await resolver(normalized, { all: true, verbatim: true });
  } catch {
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
  | { kind: 'response'; body: Buffer; contentType: string; status: number };

function requestPinned(
  url: URL,
  resolved: ResolvedAddress,
  maxBytes: number,
  timeoutMs: number
): Promise<RequestResult> {
  return new Promise((resolve, reject) => {
    const lookup: LookupFunction = (_hostname, _options, callback) => {
      callback(null, resolved.address, resolved.family);
    };
    const transport = url.protocol === 'https:' ? httpsRequest : httpRequest;
    const request = transport(
      url,
      {
        method: 'GET',
        lookup,
        headers: {
          Accept: 'application/pdf, application/rss+xml, application/atom+xml, application/xml, text/xml, text/html;q=0.9',
          'Accept-Encoding': 'identity',
          'User-Agent': 'OpenPulse/1.0 (SA Sentiment Intelligence)',
        },
      },
      (response) => {
        const status = response.statusCode ?? 0;
        const location = headerValue(response.headers, 'location');
        if ([301, 302, 303, 307, 308].includes(status)) {
          response.resume();
          if (!location) {
            reject(new Error('REMOTE_REDIRECT_INVALID'));
            return;
          }
          resolve({ kind: 'redirect', location, status });
          return;
        }

        const encoding = headerValue(response.headers, 'content-encoding').toLowerCase();
        if (encoding && encoding !== 'identity') {
          response.destroy();
          reject(new Error('REMOTE_ENCODING_BLOCKED'));
          return;
        }

        const declared = Number(headerValue(response.headers, 'content-length'));
        if (Number.isFinite(declared) && declared > maxBytes) {
          response.destroy();
          reject(new Error('REMOTE_RESPONSE_TOO_LARGE'));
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
        response.on('end', () => resolve({
          kind: 'response',
          body: Buffer.concat(chunks, total),
          contentType: headerValue(response.headers, 'content-type').toLowerCase(),
          status,
        }));
        response.on('error', reject);
      }
    );

    request.setTimeout(timeoutMs, () => request.destroy(new Error('REMOTE_TIMEOUT')));
    request.on('error', reject);
    request.end();
  });
}

export async function safeRemoteFetch(
  value: string,
  options: {
    maxBytes: number;
    timeoutMs?: number;
    maxRedirects?: number;
  }
): Promise<SafeRemoteResponse> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_REMOTE_TIMEOUT_MS;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  let url = validateRemoteUrl(value);

  for (let redirectCount = 0; redirectCount <= maxRedirects; redirectCount++) {
    const addresses = await resolvePublicAddresses(url.hostname);
    const result = await requestPinned(url, addresses[0], options.maxBytes, timeoutMs);

    if (result.kind === 'response') {
      return { ...result, finalUrl: url.toString() };
    }
    if (redirectCount === maxRedirects) throw new Error('REMOTE_REDIRECT_LIMIT');
    url = validateRemoteUrl(new URL(result.location, url).toString());
  }

  throw new Error('REMOTE_REDIRECT_LIMIT');
}
