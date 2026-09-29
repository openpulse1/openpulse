import { NextResponse } from 'next/server';
import { frontendProxyHeaders } from '@/lib/http/frontend-proxy';
import { clerkMiddleware } from '@clerk/nextjs/server';
import { requiresClerkProtection } from '@/lib/auth/route-access';

/**
 * Authentication is decided by an explicit, fail-closed route classifier
 * (lib/auth/route-access.ts) rather than by broad namespace exemptions.
 * Only the `clerk` class is protected here; `self-guarded` routes
 * authenticate themselves with the cron secret, and unknown paths default to
 * `clerk`, so a newly added route is protected before anyone remembers to
 * classify it.
 */
export default clerkMiddleware(async (auth, request) => {
  if (requiresClerkProtection(request.nextUrl.pathname)) {
    await auth.protect();
  }
  if (process.env.OPENPULSE_BACKEND_URL && request.nextUrl.pathname.startsWith('/api/')) {
    return NextResponse.next({ request: { headers: frontendProxyHeaders(request.headers, process.env.OPENPULSE_PROXY_SECRET ?? '') } });
  }
  return NextResponse.next();
}, {
  contentSecurityPolicy: {
    strict: true,
    directives: {
      'base-uri': ['self'],
      'connect-src': [
        'https://*.protect.clerk.com',
        'https://*.supabase.co',
        'wss://*.supabase.co',
      ],
      'font-src': ['self', 'https://fonts.gstatic.com'],
      'form-action': ['self'],
      'frame-ancestors': ['none'],
      'frame-src': [
        'https://challenges.cloudflare.com',
        'https://*.protect.clerk.com',
      ],
      'img-src': ['self', 'data:', 'blob:', 'https:'],
      'media-src': ['self', 'blob:'],
      'object-src': ['none'],
      'script-src': [
        'https://challenges.cloudflare.com',
        'https://*.protect.clerk.com',
      ],
      'style-src': ['self', 'unsafe-inline', 'https://fonts.googleapis.com'],
      'worker-src': ['self', 'blob:'],
    },
  },
});

export const config = {
  matcher: [
    '/((?!_next|[^?]*\\.(?:html?|css|js(?!on)|jpe?g|webp|png|gif|svg|ttf|woff2?|ico|csv|docx?|xlsx?|zip|webmanifest)).*)',
    '/(api|trpc)(.*)',
  ],
};
