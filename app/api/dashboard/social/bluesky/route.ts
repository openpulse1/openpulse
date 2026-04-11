import { NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';

export async function GET() {
  const supabase = createServiceClient();

  const { data } = await supabase
    .from('articles')
    .select('id, title, url, source_name, published_at, entity_mentions, metadata')
    .eq('source_name', 'Bluesky')
    .order('published_at', { ascending: false })
    .limit(50);

  return NextResponse.json({ posts: data || [] });
}
