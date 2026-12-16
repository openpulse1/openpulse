/**
 * Exact route classification for the Clerk middleware.
 *
 * The middleware used to exempt whole namespaces from authentication with
 * prefix patterns like `/api/admin(.*)` and `/api/agent(.*)`. That is
 * fail-open by construction: every new route added under one of those
 * prefixes was born unauthenticated, silently, and nothing in the codebase
 * said so. This module replaces that with an explicit, anchored allowlist and
 * a fail-closed default — an unrecognised path is always `clerk`.
 *
 * Three classes:
 *   public        no authentication at all (marketing pages, the access
 *                 request form, the unauthenticated status widget)
 *   self-guarded  the route handler performs its own authentication —
 *                 in every current case `verifyCronSecret`. Clerk must NOT
 *                 protect these: they are called by Vercel cron and by
 *                 scripts that carry a shared secret, not a session cookie.
 *   clerk         middleware calls `auth.protect()` before the handler runs
 *
 * Adding a route to `SELF_GUARDED_API_ROUTES` is a security decision: it
 * asserts that the handler authenticates every exported method itself.
 */

export type RouteClass = 'public' | 'self-guarded' | 'clerk';

/**
 * A dynamic segment matches exactly one non-empty path segment. It must never
 * be `.*`, which would let `/api/briefs/a/b/c` match `/api/briefs/:clientId`
 * and inherit an exemption it was never granted.
 */
const DYNAMIC_SEGMENT = '[^/]+';

const REGEX_METACHARACTERS = /[.*+?^${}()|[\]\\]/g;

/**
 * Builds an anchored pattern from a path spec. `:name` marks a dynamic
 * segment; every other character is matched literally, so `.` in
 * `/robots.txt` cannot act as a wildcard.
 */
function anchored(spec: string, options: { children?: boolean } = {}): RegExp {
  const body = spec
    .split('/')
    .map((segment) => {
      if (segment === '') return '';
      if (segment.startsWith(':')) return DYNAMIC_SEGMENT;
      return segment.replace(REGEX_METACHARACTERS, '\\$&');
    })
    .join('/');

  return new RegExp(`^${body}${options.children ? '(?:/.*)?' : ''}$`);
}

/** Pages served to signed-out visitors. */
const PUBLIC_PAGE_ROUTES: readonly RegExp[] = [
  anchored('/'),
  anchored('/privacy', { children: true }),
  anchored('/terms', { children: true }),
  // Clerk renders its own sub-routes under these (factor-one, sso-callback…).
  anchored('/sign-in', { children: true }),
  anchored('/sign-up', { children: true }),
  anchored('/robots.txt'),
  anchored('/sitemap.xml'),
];

/**
 * Public APIs, exact paths only.
 *
 * Children are deliberately NOT public. `/api/dashboard/status` returns
 * aggregate corpus counts with no tenant data; every other route under
 * `/api/dashboard` is tenant-scoped and must stay behind Clerk.
 */
const PUBLIC_API_ROUTES: readonly RegExp[] = [
  // The request-access form, which is submitted before a client exists.
  anchored('/api/access-requests'),
  anchored('/api/dashboard/status'),
];

/**
 * Routes that authenticate themselves. Every entry below calls
 * `verifyCronSecret` in each of its exported handlers and returns 401 on
 * failure; the accompanying test re-derives this list from the source files,
 * so an entry here that stops guarding itself fails the build.
 */
const SELF_GUARDED_API_ROUTES: readonly RegExp[] = [
  anchored('/api/admin/backfill-geo-tags'),
  anchored('/api/admin/generate-embeddings'),
  anchored('/api/admin/load-knowledge-base'),
  anchored('/api/admin/reset-circuit-breakers'),
  anchored('/api/alerts'),
  anchored('/api/alerts/evaluate'),
  anchored('/api/alerts/history'),
  anchored('/api/backfill/classify'),
  anchored('/api/backfill/sentiment'),
  anchored('/api/backfill/snapshots'),
  anchored('/api/briefs/generate'),
  anchored('/api/briefs/generate-all'),
  anchored('/api/briefs/:clientId'),
  anchored('/api/briefs/:clientId/:filename'),
  anchored('/api/classify/keyword'),
  anchored('/api/cron/daily-snapshots'),
  anchored('/api/cron/knowledge-index'),
  anchored('/api/cron/entity-discovery'),
  anchored('/api/cron/entity-discovery/scan'),
  anchored('/api/entities/compare'),
  anchored('/api/entities/:id/cooccurrences'),
  anchored('/api/ingest/bluesky'),
  anchored('/api/ingest/official-documents'),
  anchored('/api/ingest/pmg'),
  anchored('/api/ingest/rss'),
  anchored('/api/ingest/scrapers'),
  anchored('/api/ingest/youtube'),
  anchored('/api/ingest/youtube/backfill'),
  anchored('/api/knowledge/upload'),
  anchored('/api/narrative/detect'),
  anchored('/api/narrative/shifts'),
  anchored('/api/sentiment/process'),
  anchored('/api/sources/bias'),
  anchored('/api/status'),
];

const PUBLIC_ROUTES: readonly RegExp[] = [...PUBLIC_PAGE_ROUTES, ...PUBLIC_API_ROUTES];

/**
 * Removes a single trailing slash so `/api/status/` classifies as
 * `/api/status`. Only one, and only when something precedes it: `/api/status//`
 * normalises to `/api/status/`, matches nothing, and falls through to `clerk`.
 * Tolerating the common case must not become a way to smuggle a path past an
 * anchored pattern.
 */
export function normalizePathname(pathname: string): string {
  if (pathname.length > 1 && pathname.endsWith('/')) {
    return pathname.slice(0, -1);
  }
  return pathname;
}

export function classifyRoute(pathname: string): RouteClass {
  const path = normalizePathname(pathname);

  if (PUBLIC_ROUTES.some((pattern) => pattern.test(path))) return 'public';
  if (SELF_GUARDED_API_ROUTES.some((pattern) => pattern.test(path))) return 'self-guarded';

  // Fail closed. Anything not named above — including every route that does
  // not exist yet — requires a Clerk session.
  return 'clerk';
}

/** The single question the middleware asks. */
export function requiresClerkProtection(pathname: string): boolean {
  return classifyRoute(pathname) === 'clerk';
}
