import { describe, it, expect, vi, beforeAll } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  classifyRoute,
  normalizePathname,
  requiresClerkProtection,
  type RouteClass,
} from '@/lib/auth/route-access';

/**
 * Captures the callback the real middleware hands to clerkMiddleware, so the
 * tests below can drive the actual production wiring rather than re-testing
 * the classifier it delegates to. Classifying correctly is worthless if the
 * middleware never calls auth.protect() with the result.
 */
const clerk = vi.hoisted(() => ({
  handler: null as null | ((auth: unknown, request: unknown) => Promise<void>),
  options: null as null | Record<string, unknown>,
}));

vi.mock('@clerk/nextjs/server', () => ({
  clerkMiddleware: (
    handler: (auth: unknown, request: unknown) => Promise<void>,
    options?: Record<string, unknown>
  ) => {
    clerk.handler = handler;
    clerk.options = options ?? null;
    return handler;
  },
}));

/**
 * The middleware's route classification is the outermost authentication
 * boundary in the app, so it is tested against the filesystem rather than
 * against a hand-written list that can drift. Every `app/api/**\/route.ts`
 * file is enumerated, and every one must have an expected class declared
 * below — adding a route without classifying it fails this suite.
 */

const API_ROOT = join(process.cwd(), 'app', 'api');

/** Route-file templates, with Next.js dynamic segments left as written. */
function enumerateApiRoutes(): string[] {
  return readdirSync(API_ROOT, { recursive: true, encoding: 'utf8' })
    .filter((entry) => entry.endsWith(`route.ts`))
    .map((entry) => `/api/${entry.replace(/[\\/]?route\.ts$/, '')}`.replace(/\\/g, '/'))
    .map((path) => (path.endsWith('/') ? path.slice(0, -1) : path))
    .sort();
}

/** Substitutes a concrete value for each dynamic segment. */
function concretePath(template: string): string {
  // Excluding both brackets from the character class keeps the match
  // unambiguous, so there is nothing for the engine to backtrack over.
  return template.replace(/\[([^[\]]+)\]/g, (_match, name: string) => `sample-${name.toLowerCase()}`);
}

function readRouteSource(template: string): string {
  const relative = template.replace(/^\/api\//, '');
  return readFileSync(join(API_ROOT, relative, 'route.ts'), 'utf8');
}

/**
 * The expected class of every current API route. `self-guarded` means the
 * handler calls verifyCronSecret itself; `clerk` means middleware protects it.
 */
const EXPECTED: Record<string, RouteClass> = {
  '/api/access-requests': 'public',
  '/api/dashboard/status': 'public',

  '/api/admin/backfill-geo-tags': 'self-guarded',
  '/api/admin/generate-embeddings': 'self-guarded',
  '/api/admin/load-knowledge-base': 'self-guarded',
  '/api/admin/reset-circuit-breakers': 'self-guarded',
  '/api/alerts': 'self-guarded',
  '/api/alerts/evaluate': 'self-guarded',
  '/api/alerts/history': 'self-guarded',
  '/api/backfill/classify': 'self-guarded',
  '/api/backfill/sentiment': 'self-guarded',
  '/api/backfill/snapshots': 'self-guarded',
  '/api/briefs/[clientId]': 'self-guarded',
  '/api/briefs/[clientId]/[filename]': 'self-guarded',
  '/api/briefs/generate': 'self-guarded',
  '/api/briefs/generate-all': 'self-guarded',
  '/api/classify/keyword': 'self-guarded',
  '/api/cron/daily-snapshots': 'self-guarded',
  '/api/cron/knowledge-index': 'self-guarded',
  '/api/cron/entity-discovery': 'self-guarded',
  '/api/cron/entity-discovery/scan': 'self-guarded',
  '/api/entities/[id]/cooccurrences': 'self-guarded',
  '/api/entities/compare': 'self-guarded',
  '/api/ingest/bluesky': 'self-guarded',
  '/api/ingest/official-documents': 'self-guarded',
  '/api/ingest/pmg': 'self-guarded',
  '/api/ingest/rss': 'self-guarded',
  '/api/ingest/scrapers': 'self-guarded',
  '/api/ingest/youtube': 'self-guarded',
  '/api/ingest/youtube/backfill': 'self-guarded',
  '/api/knowledge/upload': 'self-guarded',
  '/api/narrative/detect': 'self-guarded',
  '/api/narrative/shifts': 'self-guarded',
  '/api/sentiment/process': 'self-guarded',
  '/api/sources/bias': 'self-guarded',
  '/api/status': 'self-guarded',

  '/api/agent/chat': 'clerk',
  '/api/agent/data': 'clerk',
  '/api/agent/morning-brief': 'clerk',
  '/api/agent/suggestions': 'clerk',
  '/api/dashboard/alerts': 'clerk',
  '/api/dashboard/alerts/[id]': 'clerk',
  '/api/dashboard/articles': 'clerk',
  '/api/dashboard/emerging-signals': 'clerk',
  '/api/dashboard/entity/[id]': 'clerk',
  '/api/dashboard/iec': 'clerk',
  '/api/dashboard/iec-articles': 'clerk',
  '/api/dashboard/me': 'clerk',
  '/api/dashboard/narrative-articles': 'clerk',
  '/api/dashboard/narratives': 'clerk',
  '/api/dashboard/signals': 'clerk',
  '/api/dashboard/social/bluesky': 'clerk',
  '/api/dashboard/sources': 'clerk',
  '/api/dashboard/suggestions': 'clerk',
  '/api/dashboard/watchlist': 'clerk',
  '/api/dashboard/watchlist/manage': 'clerk',
  '/api/entities/search': 'clerk',
  '/api/entities/discovery': 'clerk',
  '/api/entities/evidence': 'clerk',
};

const ROUTES = enumerateApiRoutes();
// This independently delivered endpoint may be present alongside the entity release.
// Its declared class stays protected; every other undeclared route still fails inventory checks.
const OPTIONAL_CLERK_ROUTES=['/api/iec/records'];
for(const route of OPTIONAL_CLERK_ROUTES){if(ROUTES.includes(route))EXPECTED[route]='clerk';}

/** Each route's source, read once so the assertions below stay fast. */
const SOURCES: Record<string, string> = Object.fromEntries(
  ROUTES.map((template) => [template, readRouteSource(template)])
);

describe('API route enumeration', () => {
  it('finds all required route files plus declared optional routes', () => {
    expect(ROUTES).toHaveLength(59+OPTIONAL_CLERK_ROUTES.filter(route=>ROUTES.includes(route)).length);
  });

  it('has an expected classification for every route file, and no stale entries', () => {
    expect(ROUTES).toEqual(Object.keys(EXPECTED).sort());
  });

  it('classifies every route into exactly its expected class', () => {
    const actual = Object.fromEntries(
      ROUTES.map((template) => [template, classifyRoute(concretePath(template))])
    );
    expect(actual).toEqual(EXPECTED);
  });

  it('agrees with requiresClerkProtection for every route', () => {
    for (const template of ROUTES) {
      const path = concretePath(template);
      expect(requiresClerkProtection(path)).toBe(EXPECTED[template] === 'clerk');
    }
  });
});

describe('self-guarded class is derived from the route sources, not asserted', () => {
  // The security claim behind `self-guarded` is "this handler authenticates
  // itself". Reading it back out of the source is what keeps that claim true:
  // if a route stops calling verifyCronSecret, or a new one starts, this fails.
  it('marks exactly the routes that call verifyCronSecret as self-guarded', () => {
    const guardsItself = ROUTES.filter((t) => SOURCES[t].includes('verifyCronSecret'));
    const declaredSelfGuarded = ROUTES.filter((t) => EXPECTED[t] === 'self-guarded');
    expect(guardsItself.sort()).toEqual(declaredSelfGuarded.sort());
    expect(declaredSelfGuarded).toHaveLength(34);
  });

  it('never marks a route self-guarded that has no self-authentication', () => {
    for (const template of ROUTES) {
      if (EXPECTED[template] === 'self-guarded') continue;
      expect(SOURCES[template]).not.toContain('verifyCronSecret');
    }
  });
});

describe('tenant-scoped namespaces stay behind Clerk', () => {
  it('protects every /api/dashboard route except the explicit public status route', () => {
    const dashboard = ROUTES.filter((t) => t.startsWith('/api/dashboard/'));
    expect(dashboard.length).toBeGreaterThan(1);
    for (const template of dashboard) {
      const expected = template === '/api/dashboard/status' ? 'public' : 'clerk';
      expect(classifyRoute(concretePath(template))).toBe(expected);
    }
  });

  it('protects every /api/agent route', () => {
    const agent = ROUTES.filter((t) => t.startsWith('/api/agent/'));
    expect(agent).toHaveLength(4);
    for (const template of agent) {
      expect(classifyRoute(template)).toBe('clerk');
    }
  });

  it('protects the entities routes that are not cron-guarded', () => {
    expect(classifyRoute('/api/entities/search')).toBe('clerk');
    // The two cron-guarded siblings must not have leaked into the same class.
    expect(classifyRoute('/api/entities/compare')).toBe('self-guarded');
    expect(classifyRoute('/api/entities/abc123/cooccurrences')).toBe('self-guarded');
  });
});

describe('unknown routes under every formerly broad namespace require Clerk', () => {
  // These namespaces were previously exempted wholesale with `(.*)` patterns,
  // so any route added under them was born unauthenticated.
  it.each([
    '/api/admin/anything-new',
    '/api/admin/backfill-geo-tags/child',
    '/api/agent/anything-new',
    '/api/agent/chat/child',
    '/api/ingest/anything-new',
    '/api/ingest/official-documents/child',
    '/api/ingest/rss/child',
    '/api/ingest/youtube/backfill/child',
    '/api/knowledge/anything-new',
    '/api/knowledge/upload/child',
    '/api/classify/anything-new',
    '/api/classify/keyword/child',
    '/api/sentiment/anything-new',
    '/api/narrative/anything-new',
    '/api/backfill/anything-new',
    '/api/backfill/classify/child',
    '/api/alerts/evaluate/child',
    '/api/status/anything-new',
    '/api/access-requests/child',
    '/api/dashboard/status/child',
    '/api/cron/anything-new',
    '/api/cron/knowledge-index/child',
    '/api/cron/entity-discovery/unknown-child',
    '/api/cron/entity-discovery/scan/child',
    '/api/cron/entity-discovery-extra',
    '/api/sources/anything-new',
    '/api/entities/anything-new',
    '/api/some-namespace-that-does-not-exist',
    '/api',
    '/some-future-page',
  ])('classifies %s as clerk', (path) => {
    expect(classifyRoute(path)).toBe('clerk');
    expect(requiresClerkProtection(path)).toBe(true);
  });
});

describe('dynamic patterns match one segment and do not overmatch', () => {
  it('accepts a single segment for /api/briefs/:clientId', () => {
    expect(classifyRoute('/api/briefs/client-abc')).toBe('self-guarded');
  });

  it('accepts exactly two segments for /api/briefs/:clientId/:filename', () => {
    expect(classifyRoute('/api/briefs/client-abc/2026-07-29.pdf')).toBe('self-guarded');
  });

  it('rejects a third segment under /api/briefs', () => {
    expect(classifyRoute('/api/briefs/client-abc/2026-07-29.pdf/extra')).toBe('clerk');
  });

  it('rejects the bare /api/briefs collection path', () => {
    expect(classifyRoute('/api/briefs')).toBe('clerk');
  });

  it('rejects an empty dynamic segment', () => {
    expect(classifyRoute('/api/briefs/')).toBe('clerk');
    expect(classifyRoute('/api/briefs//report.pdf')).toBe('clerk');
    expect(classifyRoute('/api/entities//cooccurrences')).toBe('clerk');
  });

  it('requires the literal trailing segment of /api/entities/:id/cooccurrences', () => {
    expect(classifyRoute('/api/entities/abc/cooccurrences')).toBe('self-guarded');
    expect(classifyRoute('/api/entities/abc/something-else')).toBe('clerk');
    expect(classifyRoute('/api/entities/abc')).toBe('clerk');
    expect(classifyRoute('/api/entities/abc/cooccurrences/child')).toBe('clerk');
  });

  it('does not let a dynamic segment swallow slashes', () => {
    // The whole point of [^/]+ over .* — this path is three segments deep and
    // must not inherit the two-segment brief exemption.
    expect(classifyRoute('/api/briefs/a/b/c')).toBe('clerk');
  });

  /**
   * Documented consequence of the dynamic route existing: any single-segment
   * child of /api/briefs really is served by app/api/briefs/[clientId]/route.ts,
   * which calls verifyCronSecret. Classifying it self-guarded is therefore
   * accurate — it is not an exemption leaking to an unhandled path.
   */
  it('treats an arbitrary single-segment brief path as self-guarded, matching what Next.js routes', () => {
    expect(classifyRoute('/api/briefs/not-a-real-client')).toBe('self-guarded');
  });
});

describe('public pages', () => {
  it.each(['/', '/privacy', '/terms', '/sign-in', '/sign-up', '/robots.txt', '/sitemap.xml'])(
    'classifies %s as public',
    (path) => {
      expect(classifyRoute(path)).toBe('public');
      expect(requiresClerkProtection(path)).toBe(false);
    }
  );

  it.each([
    '/privacy/cookies',
    '/terms/acceptable-use',
    '/sign-in/factor-one',
    '/sign-up/verify-email-address',
    '/sign-in/sso-callback/deep/child',
  ])('classifies the child page %s as public', (path) => {
    expect(classifyRoute(path)).toBe('public');
  });

  it('does not make arbitrary root-level pages public', () => {
    expect(classifyRoute('/dashboard')).toBe('clerk');
    expect(classifyRoute('/dashboard/agent')).toBe('clerk');
    expect(classifyRoute('/privacy-policy')).toBe('clerk');
    expect(classifyRoute('/terms-of-service')).toBe('clerk');
    expect(classifyRoute('/sign-invalid')).toBe('clerk');
  });

  it('treats the dot in /robots.txt as a literal, not a wildcard', () => {
    expect(classifyRoute('/robotsatxt')).toBe('clerk');
    expect(classifyRoute('/robots.txt.bak')).toBe('clerk');
    expect(classifyRoute('/sitemapaxml')).toBe('clerk');
  });

  it('keeps children of the public APIs non-public', () => {
    expect(classifyRoute('/api/access-requests')).toBe('public');
    expect(classifyRoute('/api/access-requests/123')).toBe('clerk');
    expect(classifyRoute('/api/dashboard/status')).toBe('public');
    expect(classifyRoute('/api/dashboard/status/detail')).toBe('clerk');
  });
});

describe('trailing slash normalization', () => {
  it('normalizes exactly one trailing slash', () => {
    expect(normalizePathname('/api/status/')).toBe('/api/status');
    expect(normalizePathname('/privacy/')).toBe('/privacy');
    expect(normalizePathname('/api/status')).toBe('/api/status');
  });

  it('never strips the root path itself', () => {
    expect(normalizePathname('/')).toBe('/');
    expect(classifyRoute('/')).toBe('public');
  });

  it('classifies a single trailing slash the same as the bare path', () => {
    expect(classifyRoute('/api/status/')).toBe('self-guarded');
    expect(classifyRoute('/api/dashboard/status/')).toBe('public');
    expect(classifyRoute('/privacy/')).toBe('public');
    expect(classifyRoute('/api/agent/chat/')).toBe('clerk');
  });

  it('does not let repeated slashes broaden a match', () => {
    // Only one slash is normalized away, so these stay unmatched and fail closed.
    expect(classifyRoute('/api/status//')).toBe('clerk');
    expect(classifyRoute('/api/dashboard/status//')).toBe('clerk');
    expect(classifyRoute('//api/status')).toBe('clerk');
    expect(classifyRoute('/api//status')).toBe('clerk');
  });
});

describe('fail-closed default', () => {
  it.each(['', ' ', '/..', '/api/../api/status', '/API/STATUS', '/Api/Status'])(
    'classifies the unrecognised path %j as clerk',
    (path) => {
      expect(classifyRoute(path)).toBe('clerk');
    }
  );

  it('is case-sensitive, so casing tricks cannot reach an exemption', () => {
    expect(classifyRoute('/api/status')).toBe('self-guarded');
    expect(classifyRoute('/API/status')).toBe('clerk');
    expect(classifyRoute('/Privacy')).toBe('clerk');
  });
});

/**
 * Correction 1 — exercise the real middleware callback.
 *
 * Everything above tests the classifier in isolation. These tests import the
 * actual middleware module and invoke the callback it registered with
 * clerkMiddleware, asserting on auth.protect() itself. A classifier that
 * returns the right answer into a middleware that ignores it would pass every
 * test above and protect nothing.
 */
describe('real middleware callback and auth.protect() behaviour', () => {
  let middlewareModule: typeof import('@/middleware');

  beforeAll(async () => {
    middlewareModule = await import('@/middleware');
  });

  function fakeRequest(url: string) {
    // A real URL, so nextUrl.pathname behaves exactly as it does in production.
    return { nextUrl: new URL(url, 'https://app.openpulse.co.za') };
  }

  async function invoke(url: string) {
    const protect = vi.fn(async () => undefined);
    expect(clerk.handler).toBeTypeOf('function');
    await clerk.handler!({ protect }, fakeRequest(url));
    return protect;
  }

  it('registers its callback with clerkMiddleware', () => {
    expect(middlewareModule.default).toBeTypeOf('function');
    expect(clerk.handler).toBeTypeOf('function');
  });

  it('calls auth.protect() exactly once for a clerk-class route', async () => {
    const protect = await invoke('/api/dashboard/articles');
    expect(protect).toHaveBeenCalledTimes(1);
  });

  it('does not call auth.protect() for a self-guarded route', async () => {
    const protect = await invoke('/api/ingest/rss');
    expect(protect).not.toHaveBeenCalled();
  });

  it('does not call auth.protect() for a public route', async () => {
    const protect = await invoke('/api/dashboard/status');
    expect(protect).not.toHaveBeenCalled();
  });

  it('does not call auth.protect() for a public page', async () => {
    for (const path of ['/', '/privacy', '/sign-in/factor-one', '/robots.txt', '/sitemap.xml']) {
      const protect = await invoke(path);
      expect(protect, `expected ${path} to be unprotected`).not.toHaveBeenCalled();
    }
  });

  it('protects every clerk-class API route through the real callback', async () => {
    for (const template of ROUTES.filter((t) => EXPECTED[t] === 'clerk')) {
      const protect = await invoke(concretePath(template));
      expect(protect, `expected ${template} to be protected`).toHaveBeenCalledTimes(1);
    }
  });

  it('leaves every self-guarded API route unprotected through the real callback', async () => {
    for (const template of ROUTES.filter((t) => EXPECTED[t] === 'self-guarded')) {
      const protect = await invoke(concretePath(template));
      expect(protect, `expected ${template} to be self-guarded`).not.toHaveBeenCalled();
    }
  });

  it('protects an unknown future route through the real callback', async () => {
    const protect = await invoke('/api/admin/some-route-added-next-year');
    expect(protect).toHaveBeenCalledTimes(1);
  });

  it('propagates a protect() rejection rather than swallowing it', async () => {
    // If auth.protect() throws (Clerk's unauthenticated path), the middleware
    // must not catch it — swallowing would let the request continue.
    const protect = vi.fn(async () => {
      throw new Error('unauthenticated');
    });
    await expect(
      clerk.handler!({ protect }, fakeRequest('/api/dashboard/articles'))
    ).rejects.toThrow('unauthenticated');
  });

  it('keeps the matcher config unchanged', () => {
    expect(middlewareModule.config.matcher).toEqual([
      '/((?!_next|[^?]*\\.(?:html?|css|js(?!on)|jpe?g|webp|png|gif|svg|ttf|woff2?|ico|csv|docx?|xlsx?|zip|webmanifest)).*)',
      '/(api|trpc)(.*)',
    ]);
  });

  it('enables Clerk-compatible strict CSP with the critical restrictive directives', () => {
    const csp = clerk.options?.contentSecurityPolicy as {
      strict?: boolean;
      directives?: Record<string, string[]>;
    };
    expect(csp.strict).toBe(true);
    expect(csp.directives?.['object-src']).toEqual(['none']);
    expect(csp.directives?.['frame-ancestors']).toEqual(['none']);
    expect(csp.directives?.['connect-src']).toContain('https://*.protect.clerk.com');
    // The browser never talks to the database directly.
    expect(csp.directives?.['connect-src']?.some(src => src.includes('supabase'))).toBe(false);
    expect(csp.directives?.['frame-src']).toContain('https://challenges.cloudflare.com');
  });
});

/**
 * Correction 2 — query strings must not affect classification.
 *
 * The middleware classifies request.nextUrl.pathname, which by definition
 * excludes the query string. These tests pin that down from both directions:
 * a query string must not change a real request's decision, and a raw path
 * that literally contains `?` must not match an anchored pattern.
 */
describe('query strings do not affect classification', () => {
  function pathnameOf(url: string): string {
    return new URL(url, 'https://app.openpulse.co.za').pathname;
  }

  it.each([
    ['/api/status?batch_size=100', '/api/status', 'self-guarded'],
    ['/api/dashboard/status?x=1', '/api/dashboard/status', 'public'],
    ['/api/dashboard/articles?page=2&q=abc', '/api/dashboard/articles', 'clerk'],
    ['/api/entities/search?q=test', '/api/entities/search', 'clerk'],
    ['/privacy?ref=email', '/privacy', 'public'],
    ['/api/briefs/client-abc?download=1', '/api/briefs/client-abc', 'self-guarded'],
  ])('classifies %s by its pathname %s as %s', (url, expectedPathname, expectedClass) => {
    expect(pathnameOf(url)).toBe(expectedPathname);
    expect(classifyRoute(pathnameOf(url))).toBe(expectedClass);
  });

  it.each([
    '/api/dashboard/articles?a=1',
    '/api/dashboard/articles#fragment',
    '/api/status?x=1',
    '/privacy?x=1',
  ])('fails closed when a raw path containing a query or fragment is classified directly: %s', (raw) => {
    // Defence in depth: if a caller ever passed a full request target instead
    // of a pathname, an anchored pattern must not match it.
    expect(classifyRoute(raw)).toBe('clerk');
  });

  it('does not let a query string smuggle a self-guarded suffix onto a protected route', () => {
    expect(classifyRoute(pathnameOf('/api/dashboard/articles?next=/api/status'))).toBe('clerk');
    expect(classifyRoute(pathnameOf('/api/agent/chat?redirect=/api/ingest/rss'))).toBe('clerk');
  });

  it('ignores query strings in the real middleware callback', async () => {
    const protect = vi.fn(async () => undefined);
    await clerk.handler!(
      { protect },
      { nextUrl: new URL('/api/dashboard/articles?page=2', 'https://app.openpulse.co.za') }
    );
    expect(protect).toHaveBeenCalledTimes(1);

    const unprotected = vi.fn(async () => undefined);
    await clerk.handler!(
      { protect: unprotected },
      { nextUrl: new URL('/api/ingest/rss?batch=5', 'https://app.openpulse.co.za') }
    );
    expect(unprotected).not.toHaveBeenCalled();
  });
});

/**
 * Correction 3 — verify the cron guard's import AND its invocation.
 *
 * A substring check for "verifyCronSecret" would pass on a file that merely
 * imports it, or mentions it in a comment. `self-guarded` removes the Clerk
 * layer entirely, so the claim behind it has to be checked properly: the guard
 * must come from the canonical module and must actually be called, in every
 * exported handler.
 */
describe('self-guarded routes import and invoke verifyCronSecret', () => {
  const SELF_GUARDED = ROUTES.filter((t) => EXPECTED[t] === 'self-guarded');

  /** Strips line and block comments so mentions in prose do not count. */
  function stripComments(source: string): string {
    return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  }

  it('covers all 34 self-guarded routes', () => {
    expect(SELF_GUARDED).toHaveLength(34);
  });

  it.each(SELF_GUARDED)('%s imports verifyCronSecret from the canonical module', (template) => {
    const source = stripComments(SOURCES[template]);
    expect(source).toMatch(
      /import\s*\{[^}]*\bverifyCronSecret\b[^}]*\}\s*from\s*['"]@\/lib\/auth\/cron['"]/
    );
  });

  it.each(SELF_GUARDED)('%s invokes verifyCronSecret, not just imports it', (template) => {
    const source = stripComments(SOURCES[template]);
    const calls = source.match(/\bverifyCronSecret\s*\(/g) ?? [];
    expect(calls.length).toBeGreaterThanOrEqual(1);
  });

  /**
   * Every exported HTTP handler must be covered by the guard — either calling
   * it directly, or delegating to a local function in the same file that does.
   * One level of delegation is followed, which is what the two patterns in this
   * codebase use (a shared `handle()` and an `isAuthorized()` predicate).
   */
  it.each(SELF_GUARDED)('%s guards every exported handler', (template) => {
    const source = stripComments(SOURCES[template]);

    const guardedLocals = new Set<string>();
    const localFnPattern = /(?:async\s+)?function\s+(\w+)\s*\([^)]*\)[^{]*\{/g;
    for (let m = localFnPattern.exec(source); m !== null; m = localFnPattern.exec(source)) {
      const body = source.slice(m.index, m.index + 2_000);
      if (/\bverifyCronSecret\s*\(/.test(body)) guardedLocals.add(m[1]);
    }
    const guardArrow = /const\s+(\w+)\s*=\s*(?:async\s*)?\([^)]*\)\s*(?::[^=]*)?=>/g;
    for (let m = guardArrow.exec(source); m !== null; m = guardArrow.exec(source)) {
      const body = source.slice(m.index, m.index + 2_000);
      if (/\bverifyCronSecret\s*\(/.test(body)) guardedLocals.add(m[1]);
    }

    const handlerPattern =
      /export\s+(?:async\s+)?function\s+(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s*\(/g;
    const handlers = [...source.matchAll(handlerPattern)].map((m) => ({
      method: m[1],
      start: m.index ?? 0,
    }));

    expect(handlers.length).toBeGreaterThanOrEqual(1);

    for (const [i, handler] of handlers.entries()) {
      const end = i + 1 < handlers.length ? handlers[i + 1].start : source.length;
      const body = source.slice(handler.start, end);

      const callsGuardDirectly = /\bverifyCronSecret\s*\(/.test(body);
      const delegatesToGuarded = [...guardedLocals].some((fn) =>
        new RegExp(`\\b${fn}\\s*\\(`).test(body)
      );

      expect(
        callsGuardDirectly || delegatesToGuarded,
        `${template} handler ${handler.method} is not covered by verifyCronSecret`
      ).toBe(true);
    }
  });

  it('finds no clerk-class or public route importing the cron guard', () => {
    for (const template of ROUTES) {
      if (EXPECTED[template] === 'self-guarded') continue;
      expect(stripComments(SOURCES[template])).not.toMatch(/\bverifyCronSecret\b/);
    }
  });
});
