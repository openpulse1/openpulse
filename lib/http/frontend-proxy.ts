/** Server request headers only; never returned as browser response headers. */
export function frontendProxyHeaders(original: Headers, secret: string): Headers {
  if (!secret) throw new Error('FRONTEND_PROXY_CONFIGURATION_MISSING');
  const headers = new Headers(original);
  headers.set('x-openpulse-proxy-secret', secret);
  // The Vercel edge owns this header. Never carry a caller-supplied IP override.
  const ip = original.get('x-vercel-forwarded-for')?.split(',')[0]?.trim();
  headers.set('x-openpulse-client-ip', ip && ip.length <= 128 ? ip : 'unknown');
  return headers;
}
