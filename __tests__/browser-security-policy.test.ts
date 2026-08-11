import { describe, expect, it } from 'vitest';
import nextConfig from '@/next.config';

describe('global browser security headers', () => {
  it('disables the framework disclosure header', () => {
    expect(nextConfig.poweredByHeader).toBe(false);
  });

  it('sets a restrictive Permissions-Policy alongside the existing headers', async () => {
    const groups = await nextConfig.headers?.();
    const headers = Object.fromEntries(
      (groups?.[0]?.headers ?? []).map((header) => [header.key.toLowerCase(), header.value])
    );

    expect(headers['permissions-policy']).toContain('camera=()');
    expect(headers['permissions-policy']).toContain('microphone=()');
    expect(headers['permissions-policy']).toContain('geolocation=()');
    expect(headers['x-frame-options']).toBe('DENY');
    expect(headers['strict-transport-security']).toContain('includeSubDomains');
  });
});
