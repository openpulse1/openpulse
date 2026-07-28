import { NextResponse } from 'next/server';
import { getCurrentClientOrThrow, handleAuthError } from '@/lib/auth/get-client';
import { createServiceClient } from '@/lib/supabase/server';

export async function GET(request: Request) {
  // Approved-client guard. Authorization runs before request parsing, before the
  // route's service-role data client, and before any route data query: Clerk
  // middleware only proves a session exists, and signup is public, so a pending
  // or unapproved user reaches this handler. getCurrentClientOrThrow creates its
  // own service-role client for the clients lookup; that is the authorization
  // path, not route data access.
  try {
    await getCurrentClientOrThrow();
  } catch (err) {
    return handleAuthError(err);
  }

  const { searchParams } = new URL(request.url);
  const parsedPage = Number.parseInt(searchParams.get('page') || '1', 10);
  const page = Number.isFinite(parsedPage) && parsedPage > 0 ? parsedPage : 1;
  const limitParam = searchParams.get('limit');
  const offsetParam = searchParams.get('offset');
  const parsedLimit = limitParam ? Number.parseInt(limitParam, 10) : 50;
  const pageSize = Math.min(Math.max(Number.isFinite(parsedLimit) ? parsedLimit : 50, 1), 100);
  const parsedOffset = offsetParam ? Number.parseInt(offsetParam, 10) : (page - 1) * pageSize;
  const offset = Math.max(Number.isFinite(parsedOffset) ? parsedOffset : 0, 0);
  const platformsParam = searchParams.get('platforms');

  const supabase = createServiceClient();

  let query = supabase
    .from('articles')
    .select('id, title, url, source_name, published_at, created_at, entity_mentions, metadata, platform')
    .not('source_name', 'eq', 'Bluesky')
    .order('published_at', { ascending: false, nullsFirst: false })
    .order('created_at', { ascending: false })
    .range(offset, offset + pageSize - 1);

  if (platformsParam) {
    const platforms = platformsParam.split(',').map((p) => p.trim()).filter(Boolean);
    if (platforms.length > 0) {
      query = query.in('platform', platforms);
    }
    // For non-youtube platforms, still require entity_mentions so the main feed stays clean.
    // For youtube-only requests, show all videos regardless of classification state.
    if (!(platforms.length === 1 && platforms[0] === 'youtube')) {
      query = query.not('entity_mentions', 'is', null).neq('entity_mentions', '[]');
    }
  } else {
    query = query
      .neq('platform', 'bluesky')
      .not('entity_mentions', 'is', null)
      .neq('entity_mentions', '[]');
  }

  const { data } = await query;

  return NextResponse.json({
    articles: data || [],
    hasMore: (data || []).length === pageSize,
    page,
  });
}
