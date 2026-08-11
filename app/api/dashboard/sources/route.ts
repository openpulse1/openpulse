import { NextResponse } from 'next/server';
import { getAuthenticatedClient } from '@/lib/auth/clerk';
import { createServiceClient } from '@/lib/supabase/server';
import { YOUTUBE_CHANNELS } from '@/lib/youtube/channels';
import { publicErrorResponse } from '@/lib/http/public-error';

export async function GET() {
  const authed = await getAuthenticatedClient();
  if (!authed) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const db = createServiceClient();

  const { data: feeds, error } = await db
    .from('rss_feeds')
    .select('id, name, url, credibility_tier, political_lean, source_weight, active, error_count')
    .order('credibility_tier', { ascending: true })
    .order('name', { ascending: true });

  if (error) {
    return publicErrorResponse({
      scope: 'dashboard/sources',
      code: 'SOURCE_LOOKUP_FAILED',
      cause: error,
    });
  }

  const sources = (feeds ?? []).map((f) => ({
    id: f.id,
    name: f.name,
    url: f.url,
    type: 'RSS' as string,
    credibility_tier: f.credibility_tier ?? 2,
    political_lean: Number(f.political_lean ?? 0),
    source_weight: Number(f.source_weight ?? 0.6),
    is_active: f.active ?? true,
    error_count: f.error_count ?? 0,
    status: (f.error_count ?? 0) >= 5 ? 'circuit_breaker' : f.active ? 'active' : 'paused',
  }));

  const youtube_channels = YOUTUBE_CHANNELS.map((ch) => ({
    handle: ch.handle,
    name: ch.name,
    tier: ch.tier,
  }));

  return NextResponse.json({ sources, youtube_channels });
}
