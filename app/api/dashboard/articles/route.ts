import { NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const entityIdsParam = searchParams.get('entity_ids');
  const entityIds = entityIdsParam
    ? entityIdsParam.split(',').filter(Boolean)
    : [];

  const supabase = createServiceClient();

  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);

  const { data: todayData } = await supabase
    .from('articles')
    .select('id, title, url, source_name, published_at, entity_mentions, metadata')
    .gte('published_at', todayStart.toISOString())
    .order('published_at', { ascending: false })
    .limit(200);

  let articles = todayData || [];

  // Fall back to 48h if fewer than 10 today
  if (articles.length < 10) {
    const fortyEightHoursAgo = new Date(Date.now() - 48 * 60 * 60 * 1000);
    const { data: fallback } = await supabase
      .from('articles')
      .select('id, title, url, source_name, published_at, entity_mentions, metadata')
      .gte('published_at', fortyEightHoursAgo.toISOString())
      .order('published_at', { ascending: false })
      .limit(200);
    articles = fallback || [];
  }

  // Filter by watchlist entities if provided
  if (entityIds.length > 0) {
    articles = articles.filter((article) => {
      const mentions = article.entity_mentions;
      if (!mentions || !Array.isArray(mentions)) return false;
      if (mentions.length === 0) return false;
      return mentions.some((m: Record<string, unknown>) =>
        entityIds.includes((m.entity_id || m.id || m) as string)
      );
    });
  }

  return NextResponse.json(articles.slice(0, 50));
}
