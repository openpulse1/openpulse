import type { DiscoveryStore } from './worker.js';

const RESPONSE_LIMIT = 8 * 1024 * 1024;

async function boundedJson(response: Response) {
  if (!response.ok || !response.body) throw new Error('DISCOVERY_API_UNAVAILABLE');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > RESPONSE_LIMIT) throw new Error('DISCOVERY_API_RESPONSE_LIMIT');
      chunks.push(next.value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
}

export function discoveryDataApi(env: Readonly<Record<string, string | undefined>>, request = fetch): DiscoveryStore {
  const url = URL.parse(env.DISCOVERY_DATA_API_URL ?? '');
  const token = env.DISCOVERY_DATA_API_TOKEN;
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash
    || !['/', '/rest/v1', '/rest/v1/'].includes(url.pathname) || !token) throw new Error('DISCOVERY_API_CONFIG');
  const tier = env.ENTITY_LENGTH_TIER_ENABLED === 'true';
  const base = url.href.replace(/\/$/u, '');
  async function rpc(name: string, body: object, signal: AbortSignal) {
    const response = await request(`${base}/rpc/${name}`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
    });
    return boundedJson(response);
  }
  return {
    readRegistry: signal => rpc('m3_discovery_registry', {}, signal),
    claim: (token, limit, signal) => rpc(tier ? 'm3_discovery_claim_tier' : 'm3_discovery_claim', { p_token: token, p_limit: limit }, signal),
    finish: (token, revision, results, signal) => rpc(tier ? 'm3_discovery_finish_tier' : 'm3_discovery_finish', { p_token: token, p_revision: revision, p_results: results }, signal),
  };
}
