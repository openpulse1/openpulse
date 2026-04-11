import { NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';

const ELECTION_KEYWORDS = [
  'LGE 2026', 'local government election', 'IEC',
  'electoral commission', 'ward boundary', 'ward councillor',
  'voter registration', 'coalition government',
  'municipal election', 'party list', 'ballot',
];

const POLITICAL_KEYWORDS = [
  'ANC', 'DA', 'EFF', 'IFP', 'MK', 'coalition', 'municipality',
  'municipal', 'ward', 'councillor', 'mayor', 'council',
  'election', 'vote', 'party', 'governance', 'service delivery',
  'budget', 'infrastructure', 'political',
];

const TRUSTED_SOURCES = ['Inside Politics', 'PMG Parliamentary Monitor', 'The Common Sense'];

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const party = searchParams.get('party');
  const province = searchParams.get('province');
  const supabase = createServiceClient();
  const fourteenDaysAgo = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);

  // Province query: must match province name AND a political keyword
  if (province) {
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

    const { data } = await supabase
      .from('articles')
      .select('id, title, url, source_name, published_at')
      .gte('published_at', thirtyDaysAgo.toISOString())
      .neq('platform', 'bluesky')
      .not('source_name', 'eq', 'Bluesky')
      .ilike('title', `%${province}%`)
      .order('published_at', { ascending: false })
      .limit(20);

    // Filter client-side: must also contain a political keyword
    const filtered = (data || []).filter((article) => {
      const titleLower = article.title.toLowerCase();
      return POLITICAL_KEYWORDS.some((kw) =>
        titleLower.includes(kw.toLowerCase())
      );
    });

    // If no political articles found for province, return general election articles
    if (filtered.length === 0) {
      const { data: fallback } = await supabase
        .from('articles')
        .select('id, title, url, source_name, published_at')
        .gte('published_at', thirtyDaysAgo.toISOString())
        .neq('platform', 'bluesky')
        .not('source_name', 'eq', 'Bluesky')
        .or('title.ilike.%election%,title.ilike.%municipal%,title.ilike.%LGE%')
        .order('published_at', { ascending: false })
        .limit(6);
      return NextResponse.json(fallback || []);
    }

    return NextResponse.json(filtered.slice(0, 6));
  }

  // Party query
  if (party) {
    const { data } = await supabase
      .from('articles')
      .select('id, title, url, source_name, published_at')
      .gte('published_at', fourteenDaysAgo.toISOString())
      .neq('platform', 'bluesky')
      .not('source_name', 'eq', 'Bluesky')
      .ilike('title', `%${party.split(' ')[0]}%`)
      .order('published_at', { ascending: false })
      .limit(6);
    return NextResponse.json(data || []);
  }

  // General IEC feed: high-precision keywords + trusted sources
  const orFilter = ELECTION_KEYWORDS
    .map((k) => `title.ilike.%${k}%`)
    .join(',');

  const sourceFilter = TRUSTED_SOURCES
    .map((s) => `source_name.eq.${s}`)
    .join(',');

  const { data } = await supabase
    .from('articles')
    .select('id, title, url, source_name, published_at')
    .gte('published_at', fourteenDaysAgo.toISOString())
    .neq('platform', 'bluesky')
    .not('source_name', 'eq', 'Bluesky')
    .or(`${orFilter},${sourceFilter}`)
    .order('published_at', { ascending: false })
    .limit(30);

  // Client-side filter: must contain election keyword OR be from trusted source
  const filtered = (data || []).filter((article) => {
    if (TRUSTED_SOURCES.includes(article.source_name)) return true;
    const titleLower = article.title.toLowerCase();
    return ELECTION_KEYWORDS.some((kw) =>
      titleLower.includes(kw.toLowerCase())
    );
  });

  return NextResponse.json(filtered.slice(0, 20));
}
