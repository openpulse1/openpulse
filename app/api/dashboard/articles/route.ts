import { NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const page = parseInt(searchParams.get('page') || '1');
  const pageSize = 50;
  const offset = (page - 1) * pageSize;
  const platformsParam = searchParams.get('platforms'); // e.g. "rss,youtube" or "youtube"

  const supabase = createServiceClient();

  let query = supabase
    .from('articles')
    .select('id, title, url, source_name, published_at, entity_mentions, metadata, platform')
    .not('source_name', 'eq', 'Bluesky')
    .not('entity_mentions', 'is', null)
    .neq('entity_mentions', '[]')
    .order('published_at', { ascending: false })
    .range(offset, offset + pageSize - 1);

  if (platformsParam) {
    const platforms = platformsParam.split(',').map((p) => p.trim()).filter(Boolean);
    if (platforms.length > 0) {
      query = query.in('platform', platforms);
    }
  } else {
    // Default: exclude bluesky
    query = query.neq('platform', 'bluesky');
  }

  const { data } = await query;

  return NextResponse.json({
    articles: data || [],
    hasMore: (data || []).length === pageSize,
    page,
  });
}
