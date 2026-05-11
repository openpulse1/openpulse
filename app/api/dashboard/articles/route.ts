import { NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const page = parseInt(searchParams.get('page') || '1');
  const limitParam = searchParams.get('limit');
  const offsetParam = searchParams.get('offset');
  const pageSize = limitParam ? Math.min(parseInt(limitParam, 10) || 50, 100) : 50;
  const offset = offsetParam ? parseInt(offsetParam, 10) : (page - 1) * pageSize;
  const platformsParam = searchParams.get('platforms');

  const supabase = createServiceClient();

  let query = supabase
    .from('articles')
    .select('id, title, url, source_name, published_at, created_at, entity_mentions, metadata, platform')
    .not('source_name', 'eq', 'Bluesky')
    .order('published_at', { ascending: false })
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
