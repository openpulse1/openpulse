import { NextResponse } from 'next/server';
import { getCurrentClientOrThrow, handleAuthError } from '@/lib/auth/get-client';
import { createServiceClient } from '@/lib/supabase/server';

export async function GET() {
  // Approved-client guard. Authorization runs before the route's service-role
  // data client and before any route data query: Clerk middleware only proves a
  // session exists, and signup is public, so a pending or unapproved user reaches
  // this handler. getCurrentClientOrThrow creates its own service-role client for
  // the clients lookup; that is the authorization path, not route data access.
  try {
    await getCurrentClientOrThrow();
  } catch (err) {
    return handleAuthError(err);
  }

  const supabase = createServiceClient();

  const { data } = await supabase
    .from('articles')
    .select('id, title, url, source_name, published_at, entity_mentions, metadata')
    .eq('source_name', 'Bluesky')
    .order('published_at', { ascending: false })
    .limit(50);

  return NextResponse.json({ posts: data || [] });
}
