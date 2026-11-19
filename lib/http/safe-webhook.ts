import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpsRequest } from 'node:https';
import { createPinnedLookup, resolvePublicAddresses, validateRemoteUrl, type ResolvedAddress } from './safe-remote-fetch';

type Resolver = (hostname: string, options: { all: true; verbatim: true }) => Promise<ResolvedAddress[]>;
type Transport = typeof httpsRequest;

const MAX_RESPONSE_BYTES = 64 * 1024;

/** Accepts only an HTTPS URL that passes the shared remote-URL rules (no credentials,
 *  no private or local hosts, standard port). Used when a webhook is saved and again
 *  before every delivery. */
export function validateWebhookUrl(value: string): URL {
  const url = validateRemoteUrl(value);
  if (url.protocol !== 'https:') throw new Error('WEBHOOK_HTTPS_REQUIRED');
  return url;
}

/**
 * POSTs a JSON body to a public HTTPS webhook. Every resolved address must be public
 * and the connection is pinned to them, so DNS rebinding cannot redirect it. Redirects
 * are never followed (a 3xx is a failed delivery). The response body is discarded
 * after at most 64 KiB. Resolves with the HTTP status; rejects with a stable code.
 */
export async function postWebhook(
  value: string,
  payload: unknown,
  options: { timeoutMs?: number; resolver?: Resolver; transport?: Transport } = {},
): Promise<{ status: number }> {
  const url = validateWebhookUrl(value);
  const timeoutMs = options.timeoutMs ?? 15_000;
  const resolved = await resolvePublicAddresses(url.hostname, options.resolver ?? dnsLookup, timeoutMs);
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  const transport = options.transport ?? httpsRequest;

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error: Error | null, status = 0) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) { try { request.destroy(); } catch { /* already closed */ } reject(error); }
      else resolve({ status });
    };
    const timer = setTimeout(() => finish(new Error('WEBHOOK_TIMEOUT')), timeoutMs);
    const request = transport(url, {
      method: 'POST',
      lookup: createPinnedLookup(resolved),
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': String(body.length),
        'User-Agent': 'OpenPulse/1.0 (alerts)',
      },
    }, (response) => {
      const status = response.statusCode ?? 0;
      if (status >= 300 && status < 400) {
        response.resume();
        finish(new Error('WEBHOOK_REDIRECT_REFUSED'));
        return;
      }
      let total = 0;
      response.on('data', (chunk: Buffer | string) => {
        total += Buffer.byteLength(chunk);
        if (total > MAX_RESPONSE_BYTES) { response.destroy(); finish(null, status); }
      });
      response.on('end', () => finish(null, status));
      response.on('error', () => finish(new Error('WEBHOOK_DELIVERY_FAILED')));
    });
    request.on('error', () => finish(new Error('WEBHOOK_DELIVERY_FAILED')));
    request.end(body);
  });
}
