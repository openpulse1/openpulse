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
});

export const config = {
  matcher: [
    '/((?!_next|[^?]*\\.(?:html?|css|js(?!on)|jpe?g|webp|png|gif|svg|ttf|woff2?|ico|csv|docx?|xlsx?|zip|webmanifest)).*)',
    '/(api|trpc)(.*)',
  ],
};
