import { NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';

export async function GET() {
  const supabase = createServiceClient();

  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);

  // Fetch today's articles first
  const { data: todayArticles } = await supabase
    .from('articles')
    .select('id, title, url, source_name, published_at, entity_mentions, metadata')
    .gte('published_at', todayStart.toISOString())
    .order('published_at', { ascending: false })
    .limit(100);

  // Filter to only political articles client-side
  // entity_mentions must be a non-empty array
  const political = (todayArticles || []).filter((a) => {
    if (!a.entity_mentions) return false;
    if (!Array.isArray(a.entity_mentions)) return false;
    return a.entity_mentions.length > 0;
  });

  // If fewer than 10 political articles today, fall back to last 48 hours
  if (political.length < 10) {
    const fortyEightHoursAgo = new Date(Date.now() - 48 * 60 * 60 * 1000);
    const { data: fallbackArticles } = await supabase
      .from('articles')
      .select('id, title, url, source_name, published_at, entity_mentions, metadata')
      .gte('published_at', fortyEightHoursAgo.toISOString())
      .order('published_at', { ascending: false })
      .limit(200);

    const fallbackPolitical = (fallbackArticles || []).filter((a) => {
      if (!a.entity_mentions) return false;
      if (!Array.isArray(a.entity_mentions)) return false;
      return a.entity_mentions.length > 0;
    });

    return NextResponse.json(fallbackPolitical.slice(0, 50));
  }

  return NextResponse.json(political.slice(0, 50));
}
