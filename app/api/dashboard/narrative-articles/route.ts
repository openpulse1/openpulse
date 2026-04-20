import { NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const entityId = searchParams.get('entity_id');
  if (!entityId) return NextResponse.json([]);

  const supabase = createServiceClient();
  const sevenDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

  const { data } = await supabase
    .from('articles')
    .select('id, title, url, source_name, published_at')
    .gte('published_at', sevenDaysAgo.toISOString())
    .neq('platform', 'bluesky')
    .filter('entity_mentions', 'cs', JSON.stringify([{ entity_id: entityId }]))
    .order('published_at', { ascending: false })
    .limit(6);

  if (!data || data.length === 0) {
    const { data: fallback } = await supabase
      .from('articles')
      .select('id, title, url, source_name, published_at')
      .gte('published_at', sevenDaysAgo.toISOString())
      .neq('platform', 'bluesky')
      .order('published_at', { ascending: false })
      .limit(6);
    return NextResponse.json(fallback || []);
  }

  return NextResponse.json(data);
}
