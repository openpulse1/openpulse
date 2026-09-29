import { afterEach, expect, it, vi } from 'vitest';
import config from '@/next.config';
afterEach(() => vi.unstubAllEnvs());
it('keeps API routing local until an Azure origin is explicitly configured', async () => {
  vi.stubEnv('OPENPULSE_BACKEND_URL', ''); expect(await config.rewrites!()).toEqual([]);
});
it('routes every API path before filesystem resolution and leaves frontend paths alone', async () => {
  vi.stubEnv('OPENPULSE_BACKEND_URL', 'https://app-openpulse-backend-prod.azurewebsites.net');
  vi.stubEnv('OPENPULSE_AZURE_BACKEND', '');
  expect(await config.rewrites!()).toEqual({ beforeFiles: [{ source: '/api/:path*', destination: 'https://app-openpulse-backend-prod.azurewebsites.net/api/:path*' }] });
});
it.each(['http://example.com', 'https://example.com', 'https://x.azurewebsites.net/api', 'https://x.azurewebsites.net/?x=y', 'https://user:secret@x.azurewebsites.net'])('refuses an invalid backend origin', async origin => {
  vi.stubEnv('OPENPULSE_BACKEND_URL', origin); await expect(config.rewrites!()).rejects.toThrow('INVALID_BACKEND_ORIGIN');
});
it('refuses to configure a proxy on the Azure backend itself', async () => {
  vi.stubEnv('OPENPULSE_BACKEND_URL', 'https://x.azurewebsites.net'); vi.stubEnv('OPENPULSE_AZURE_BACKEND', 'true');
  await expect(config.rewrites!()).rejects.toThrow('BACKEND_PROXY_LOOP');
});
it('overwrites caller-supplied proxy overrides while preserving cookies and authorization', async () => {
  const { frontendProxyHeaders } = await import('@/lib/http/frontend-proxy');
  const original = new Headers({ cookie: 'session=fixture', authorization: 'Bearer fixture',
    'x-openpulse-proxy-secret': 'forged', 'x-openpulse-client-ip': 'forged', 'x-vercel-forwarded-for': '203.0.113.8' });
  const result = frontendProxyHeaders(original, 'private-fixture');
  expect(result.get('x-openpulse-proxy-secret')).toBe('private-fixture');
  expect(result.get('x-openpulse-client-ip')).toBe('203.0.113.8');
  expect(result.get('cookie')).toBe('session=fixture'); expect(result.get('authorization')).toBe('Bearer fixture');
  expect(original.get('x-openpulse-proxy-secret')).toBe('forged');
});
