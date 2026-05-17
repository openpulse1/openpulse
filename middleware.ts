import { clerkMiddleware, createRouteMatcher } from '@clerk/nextjs/server';

const isPublicRoute = createRouteMatcher([
  '/',
  '/sign-in(.*)',
  '/sign-up(.*)',
  '/api/status(.*)',
  '/api/access-requests(.*)',
  '/api/ingest(.*)',
  '/api/classify(.*)',
  '/api/sentiment(.*)',
  '/api/narrative(.*)',
  '/api/alerts/evaluate(.*)',
  '/api/backfill(.*)',
  '/api/briefs(.*)',
  '/api/admin(.*)',
  '/api/agent(.*)',
  '/api/knowledge(.*)',
  '/api/debug/knowledge-search(.*)',
  '/api/dashboard/status(.*)',
]);

export default clerkMiddleware(async (auth, request) => {
  if (!isPublicRoute(request)) {
    await auth.protect();
  }
});

export const config = {
  matcher: [
    '/((?!_next|[^?]*\\.(?:html?|css|js(?!on)|jpe?g|webp|png|gif|svg|ttf|woff2?|ico|csv|docx?|xlsx?|zip|webmanifest)).*)',
    '/(api|trpc)(.*)',
  ],
};
