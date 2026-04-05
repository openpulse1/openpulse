import { NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const party = searchParams.get('party');
  const supabase = createServiceClient();
  const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

  if (party) {
    const { data } = await supabase
      .from('articles')
      .select('id, title, url, source_name, published_at')
      .gte('published_at', sevenDaysAgo.toISOString())
      .ilike('title', `%${party.split(' ')[0]}%`)
      .order('published_at', { ascending: false })
      .limit(6);
    return NextResponse.json(data || []);
  }

  const keywords = ['election', 'LGE', 'municipal', 'IEC', 'ward', 'councillor', 'ballot', 'coalition', 'vote'];
  const orFilter = keywords.map((k) => `title.ilike.%${k}%`).join(',');

  const { data } = await supabase
    .from('articles')
    .select('id, title, url, source_name, published_at')
    .gte('published_at', sevenDaysAgo.toISOString())
    .or(orFilter)
    .order('published_at', { ascending: false })
    .limit(20);

  return NextResponse.json(data || []);
}
