import { NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';

const ELECTION_KEYWORDS = [
  'LGE', 'local government election', 'IEC', 'electoral commission',
  'ward councillor', 'ward boundary', 'voter registration',
  'election 2026', 'ballot', 'polling station', 'by-election',
  'coalition government', 'party list', 'proportional representation',
  'MDB', 'demarcation', 'municipal council election',
];

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const party = searchParams.get('party');
  const province = searchParams.get('province');
  const supabase = createServiceClient();
  const fourteenDaysAgo = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);

  if (province) {
    const { data } = await supabase
      .from('articles')
      .select('id, title, url, source_name, published_at')
      .gte('published_at', fourteenDaysAgo.toISOString())
      .ilike('title', `%${province}%`)
      .order('published_at', { ascending: false })
      .limit(3);
    return NextResponse.json(data || []);
  }

  if (party) {
    const { data } = await supabase
      .from('articles')
      .select('id, title, url, source_name, published_at')
      .gte('published_at', fourteenDaysAgo.toISOString())
      .ilike('title', `%${party.split(' ')[0]}%`)
      .order('published_at', { ascending: false })
      .limit(6);
    return NextResponse.json(data || []);
  }

  const orFilter = ELECTION_KEYWORDS
    .map((k) => `title.ilike.%${k}%`)
    .join(',');

  const { data } = await supabase
    .from('articles')
    .select('id, title, url, source_name, published_at')
    .gte('published_at', fourteenDaysAgo.toISOString())
    .or(`${orFilter},source_name.eq.Inside Politics,source_name.eq.PMG Parliamentary Monitor,source_name.eq.The Common Sense`)
    .order('published_at', { ascending: false })
    .limit(20);

  return NextResponse.json(data || []);
}
