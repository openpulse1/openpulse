import { describe, expect, it, vi } from 'vitest';

// ---------------------------------------------------------------------------
// Clerk script nonce under a strict CSP.
//
// clerkMiddleware({ contentSecurityPolicy: { strict: true } }) emits
//   script-src 'strict-dynamic' 'nonce-<per-request>' …
// Under 'strict-dynamic' every host-source entry in script-src is IGNORED by
// the browser, so a script tag without the matching nonce is blocked — which is
// exactly what happened to clerk.browser.js in production: the response carried
// `x-nonce` and a nonce'd CSP, and the rendered tag had no nonce attribute.
//
// The nonce only reaches the tag when <ClerkProvider dynamic> is used: the SDK
// mounts DynamicClerkScripts solely on that prop, and only that component reads
// the request header. These tests pin both halves of that contract.
// ---------------------------------------------------------------------------

const h = vi.hoisted(() => ({
  ClerkProvider: function ClerkProviderStub() { return null; },
  headerValues: new Map<string, string>(),
}));

vi.mock('next/font/google', () => ({
  Playfair_Display: () => ({ variable: '--font-playfair' }),
  IBM_Plex_Sans: () => ({ variable: '--font-ibm-plex-sans' }),
  IBM_Plex_Mono: () => ({ variable: '--font-ibm-plex-mono' }),
}));
vi.mock('@clerk/nextjs', () => ({ ClerkProvider: h.ClerkProvider }));
vi.mock('next/headers', () => ({
  headers: async () => ({ get: (k: string) => h.headerValues.get(k.toLowerCase()) ?? null }),
}));

import RootLayout from '@/app/layout';

type El = { type: unknown; props: Record<string, unknown> };

describe('root layout opts into the dynamic Clerk scripts path', () => {
  it('passes `dynamic` to ClerkProvider', () => {
    const el = RootLayout({ children: 'x' }) as unknown as El;
    expect(el.type).toBe(h.ClerkProvider);
    // Truthy, not merely present: `dynamic={false}` would silently disable the
    // scripts slot again and reintroduce the block.
    expect(el.props.dynamic).toBe(true);
  });

  it('still renders the document shell unchanged', () => {
    const el = RootLayout({ children: 'x' }) as unknown as El;
    const html = el.props.children as El;
    expect(html.type).toBe('html');
    expect(html.props.lang).toBe('en');
  });
});

describe('middleware emits a nonce-bearing strict CSP', () => {
  // Exercises the real exported middleware, so this covers the policy we ship
  // rather than a restatement of it.
  it('serves strict-dynamic with a per-request nonce and publishes x-nonce', async () => {
    process.env.CLERK_SECRET_KEY ||= 'sk_test_stub';
    process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY ||= 'pk_test_c3R1Yi5jbGVyay5hY2NvdW50cy5kZXYk';
    const { NextRequest } = await import('next/server');
    const middleware = (await import('@/middleware')).default as unknown as
      (req: unknown, evt: unknown) => Promise<Response>;

    const res = await middleware(new NextRequest('https://app.openpulse.co.za/sign-in'), {});
    const csp = res.headers.get('content-security-policy') ?? '';
    const scriptSrc = csp.split(';').map((d) => d.trim()).find((d) => d.startsWith('script-src')) ?? '';

    expect(scriptSrc).toContain("'strict-dynamic'");
    const cspNonce = scriptSrc.match(/'nonce-([^']+)'/)?.[1];
    expect(cspNonce).toBeTruthy();

    // The header DynamicClerkScripts reads must carry the same value, or the
    // rendered tag would be stamped with a nonce the policy does not accept.
    expect(res.headers.get('x-nonce')).toBe(cspNonce);

    // Deliberately NOT asserted here: Clerk adds 'unsafe-eval' to script-src
    // outside production for its dev tooling, so it is present under vitest and
    // `next dev` and absent in the production response (verified against the
    // live header). That is the dependency's behaviour, not ours — what this
    // repository must never do is add it itself, which the source-level check
    // below covers.
  });

  it('issues a different nonce per request', async () => {
    const { NextRequest } = await import('next/server');
    const middleware = (await import('@/middleware')).default as unknown as
      (req: unknown, evt: unknown) => Promise<Response>;
    const a = await middleware(new NextRequest('https://app.openpulse.co.za/sign-in'), {});
    const b = await middleware(new NextRequest('https://app.openpulse.co.za/sign-in'), {});
    expect(a.headers.get('x-nonce')).toBeTruthy();
    expect(a.headers.get('x-nonce')).not.toBe(b.headers.get('x-nonce'));
  });
});

describe('strict CSP is preserved', () => {
  it('keeps strict mode on and adds no script-loosening directives', async () => {
    const src = await import('node:fs').then((fs) =>
      fs.readFileSync(new URL('../middleware.ts', import.meta.url), 'utf8'),
    );
    expect(src).toContain('strict: true');
    // The tempting "fixes" for this blocker, all of which defeat the policy.
    expect(src).not.toContain('unsafe-eval');
    expect(src).not.toContain('unsafe-hashes');
    expect(src).not.toMatch(/script-src[^\]]*\bhttps:(?!\/\/)/);
    expect(src).not.toMatch(/script-src[^\]]*'\*'/);
    expect(src).not.toContain('clerk.accounts.dev');
  });
});
