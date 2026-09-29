import { request as httpsRequest } from 'node:https';
import { rootCertificates } from 'node:tls';
import { createPinnedLookup, resolvePublicAddresses, validateRemoteUrl } from '@/lib/http/safe-remote-fetch';
import { PUBLISHER_INTERMEDIATES } from './publisher-certificates';

const HOSTS = new Set(['www.elections.org.za', 'www.siu.org.za', 'www.pprotect.org', 'www.agsa.co.za', 'www.saps.gov.za']);
export interface PublisherPage { body: Buffer; status: number; location?: string; cookies: string[]; contentType: string }

export function publisherUrl(value: string): URL {
  const url = validateRemoteUrl(value);
  if (url.protocol !== 'https:' || !HOSTS.has(url.hostname)) throw new Error('PUBLISHER_HOST_BLOCKED');
  return url;
}

/** Public publisher pages only. TLS/hostname checks and DNS pinning remain enabled. */
export async function fetchPublisher(value: string, deadline: number,
  options: { form?: URLSearchParams; cookie?: string; manualRedirect?: boolean } = {},
): Promise<PublisherPage> {
  let url = publisherUrl(value);
  const end = Math.min(deadline, Date.now() + 15_000);
  for (let hop = 0; hop <= 3; hop++) {
    const remaining = end - Date.now();
    if (remaining <= 0) throw new Error('SCRAPER_DEADLINE');
    const addresses = await resolvePublicAddresses(url.hostname, undefined, remaining);
    const page = await publisherHop(url, addresses, end, options);
    if (![301, 302, 303, 307, 308].includes(page.status) || options.manualRedirect) return page;
    if (!page.location || hop === 3) throw new Error('PUBLISHER_REDIRECT_INVALID');
    const next = publisherUrl(new URL(page.location, url).href);
    if (next.origin !== url.origin) throw new Error('PUBLISHER_REDIRECT_HOST_BLOCKED');
    if (options.form) throw new Error('PUBLISHER_FORM_REDIRECT_REQUIRES_REVIEW');
    url = next;
  }
  throw new Error('PUBLISHER_REDIRECT_INVALID');
}

function publisherHop(url: URL, addresses: Awaited<ReturnType<typeof resolvePublicAddresses>>, end: number,
  options: { form?: URLSearchParams; cookie?: string },
): Promise<PublisherPage> {
  return new Promise<PublisherPage>((resolve, reject) => {
      const payload = options.form?.toString();
      const intermediate = PUBLISHER_INTERMEDIATES[url.hostname];
      const req = httpsRequest(url, {
        method: payload ? 'POST' : 'GET', lookup: createPinnedLookup(addresses),
        ...(intermediate ? { ca: [...rootCertificates, intermediate] } : {}),
        headers: { 'User-Agent': 'OpenPulse/1.0 (SA Sentiment Intelligence)',
          Accept: 'text/html,application/pdf', 'Accept-Encoding': 'identity',
          ...(options.cookie ? { Cookie: options.cookie } : {}),
          ...(payload ? { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(payload) } : {}),
        },
      }, (res) => {
        if (res.headers['content-encoding'] && res.headers['content-encoding'] !== 'identity') {
          res.destroy(new Error('PUBLISHER_ENCODING_BLOCKED')); return;
        }
        const chunks: Buffer[] = []; let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > 4_000_000) { res.destroy(new Error('PUBLISHER_RESPONSE_TOO_LARGE')); return; }
          chunks.push(chunk);
        });
        res.on('error', reject);
        res.on('end', () => resolve({ body: Buffer.concat(chunks), status: res.statusCode ?? 0,
          location: res.headers.location, cookies: cookieValues(res.headers['set-cookie'] ?? []),
          contentType: res.headers['content-type'] ?? '',
        }));
      });
      const timer = setTimeout(() => req.destroy(new Error('SCRAPER_DEADLINE')), Math.max(0, end - Date.now()));
      req.on('error', reject); req.on('close', () => clearTimeout(timer));
      req.end(payload);
    });
}

function cookieValues(headers: string[]): string[] {
  return headers.map(value => value.split(';')[0]);
}
