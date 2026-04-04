import { NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';

export async function GET() {
  const supabase = createServiceClient();

  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);

  const { data: todayData } = await supabase
    .from('articles')
    .select('id, title, url, source_name, published_at, entity_mentions, metadata')
    .gte('published_at', todayStart.toISOString())
    .order('published_at', { ascending: false })
    .limit(50);

  if (!todayData || todayData.length < 10) {
    const fortyEightHoursAgo = new Date(Date.now() - 48 * 60 * 60 * 1000);
    const { data: fallback } = await supabase
      .from('articles')
      .select('id, title, url, source_name, published_at, entity_mentions, metadata')
      .gte('published_at', fortyEightHoursAgo.toISOString())
      .order('published_at', { ascending: false })
      .limit(50);
    return NextResponse.json(fallback || []);
  }

  return NextResponse.json(todayData);
}
