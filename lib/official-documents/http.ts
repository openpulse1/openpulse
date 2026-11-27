import { request } from 'node:https';
import { createPinnedLookup, resolvePublicAddresses, validateRemoteUrl } from '@/lib/http/safe-remote-fetch';

export const COMMISSION_ORIGIN = 'https://criminaljusticecommission.org.za';
export const COMMISSION_CATALOGUE = 'https://kygcssfahsvxmdvynbge.supabase.co';
export const GAZETTE_ORIGIN = 'https://www.gov.za';

/** No redirect or caller-supplied host can move a publisher credential elsewhere. */
export function publisherUrl(value: string): URL {
  const url = validateRemoteUrl(value);
  if (url.protocol !== 'https:' || ![GAZETTE_ORIGIN, COMMISSION_ORIGIN, COMMISSION_CATALOGUE].includes(url.origin)) {
    throw new Error('OFFICIAL_HOST_BLOCKED');
  }
  return url;
}

/** Socket and DNS errors carry no stable code; give them one so a failing document can be diagnosed from logs. */
function coded(error: unknown): Error {
  if (error instanceof Error && /^[A-Z][A-Z0-9_]{2,63}$/u.test(error.message)) return error;
  return new Error('OFFICIAL_NETWORK_FAILED', { cause: error });
}

export async function publisherFetch(value: string, deadline: number, options: {
  maxBytes?: number; apiKey?: string; jsonBody?: Record<string, unknown>;
} = {}): Promise<Buffer> {
  const url = publisherUrl(value);
  if (options.apiKey && url.origin !== COMMISSION_CATALOGUE) throw new Error('OFFICIAL_KEY_HOST_BLOCKED');
  const end = Math.min(deadline, Date.now() + 20_000);
  const remaining = () => Math.max(0, end - Date.now());
  if (!remaining()) throw new Error('OFFICIAL_DEADLINE');
  const addresses = await resolvePublicAddresses(url.hostname, undefined, remaining()).catch(error => { throw coded(error); });
  if (!remaining()) throw new Error('OFFICIAL_DEADLINE');
  const body = options.jsonBody ? JSON.stringify(options.jsonBody) : undefined;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => req.destroy(new Error('OFFICIAL_TIMEOUT')), remaining());
    const req = request(url, {
      method: body ? 'POST' : 'GET', lookup: createPinnedLookup(addresses),
      headers: {
        'User-Agent': 'OpenPulse/1.0 (official document collection)',
        'Accept-Encoding': 'identity',
        ...(options.apiKey ? { apikey: options.apiKey } : {}),
        ...(body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {}),
      },
    }, response => {
      if (response.statusCode !== 200) {
        response.resume(); req.destroy(new Error('OFFICIAL_HTTP_FAILED')); return;
      }
      const encoding = response.headers['content-encoding'];
      if (encoding && encoding !== 'identity') {
        req.destroy(new Error('OFFICIAL_ENCODING_BLOCKED')); return;
      }
      const maxBytes = options.maxBytes ?? 2 * 1024 * 1024;
      if (Number(response.headers['content-length']) > maxBytes) {
        req.destroy(new Error('OFFICIAL_BODY_LIMIT')); return;
      }
      const chunks: Buffer[] = []; let size = 0;
      response.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxBytes) req.destroy(new Error('OFFICIAL_BODY_LIMIT'));
        else chunks.push(chunk);
      });
      response.on('end', () => { clearTimeout(timer); resolve(Buffer.concat(chunks)); });
      response.on('error', error => { clearTimeout(timer); reject(coded(error)); });
    });
    req.on('error', error => { clearTimeout(timer); reject(coded(error)); });
    req.end(body);
  });
}
