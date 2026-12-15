import { request as httpsRequest } from 'node:https';
import { rootCertificates } from 'node:tls';
import { createPinnedLookup, resolvePublicAddresses, validateRemoteUrl } from '@/lib/http/safe-remote-fetch';
import { PUBLISHER_INTERMEDIATES } from './publisher-certificates';

const HOSTS = new Set(['www.elections.org.za', 'www.siu.org.za', 'www.pprotect.org', 'www.agsa.co.za', 'www.saps.gov.za']);
const PPSA_API_HOST = 'ppsa-backend-1001460680037.africa-south1.run.app';
const PPSA_ARCHIVE_PATH = '/api/v1/content/archive/media';
export const PUBLIC_PROTECTOR_ARCHIVE_URL = `https://${PPSA_API_HOST}${PPSA_ARCHIVE_PATH}?category=Media+Statement&pageSize=20&page=1`;
export interface PublisherPage { body: Buffer; status: number; location?: string; cookies: string[]; contentType: string }

export function publisherUrl(value: string): URL {
  const url = validateRemoteUrl(value);
  if (url.protocol !== 'https:') throw new Error('PUBLISHER_HOST_BLOCKED');
  if (HOSTS.has(url.hostname)) return url;
  // The official site's public content API and its own PDF bucket. Keep these
  // exceptions narrower than their shared hosting domains.
  if (url.hostname === PPSA_API_HOST && url.pathname === PPSA_ARCHIVE_PATH && !url.port && !url.hash) {
    const entries = [...url.searchParams.entries()];
    const slug = url.searchParams.get('slug');
    if ((entries.length === 1 && slug && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) && slug.length <= 500)
      || (entries.length === 3 && url.searchParams.get('category') === 'Media Statement'
        && url.searchParams.get('pageSize') === '20' && url.searchParams.get('page') === '1')) return url;
  }
  if (url.hostname === 'storage.googleapis.com' && !url.port && !url.search && !url.hash
    && /^\/sagov-ppsa-prod-cms-media\/uploads\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_.-]+\.pdf$/.test(url.pathname)) return url;
  throw new Error('PUBLISHER_HOST_BLOCKED');
}

/** Per-request ceiling. The IEC news listing answers in about 14 s (Azure p50 13.9 s, max 14.9 s
 * over 4 days to 15 Dec 2026), so it gets 45 s; every other publisher keeps 15 s. The job deadline
 * still bounds the whole run. */
export function publisherRequestCapMs(url: URL): number {
  return url.hostname === 'www.elections.org.za' ? 45_000 : 15_000;
}

/** Public publisher pages only. TLS/hostname checks and DNS pinning remain enabled. */
export async function fetchPublisher(value: string, deadline: number,
  options: { form?: URLSearchParams; cookie?: string; manualRedirect?: boolean } = {},
): Promise<PublisherPage> {
  let url = publisherUrl(value);
  const end = Math.min(deadline, Date.now() + publisherRequestCapMs(url));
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
          Accept: 'text/html,application/pdf,application/json', 'Accept-Encoding': 'identity',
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
