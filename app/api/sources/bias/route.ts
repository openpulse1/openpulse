import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';
import { verifyCronSecret } from '@/lib/auth/cron';
import { publicErrorResponse } from '@/lib/http/public-error';

export async function GET(request: NextRequest) {
  if (!verifyCronSecret(request.headers.get('authorization'), request.headers.get('x-cron-secret'))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const supabase = createServiceClient();

  const { data, error } = await supabase
    .from('rss_feeds')
    .select('name, credibility_tier, political_lean, source_weight')
    .eq('active', true)
    .order('credibility_tier')
    .order('name');

  if (error) {
    return publicErrorResponse({
      scope: 'sources/bias',
      code: 'SOURCE_LOOKUP_FAILED',
      cause: error,
    });
  }

  return NextResponse.json({
    feeds: data.map((f) => ({
      name: f.name,
      credibility_tier: f.credibility_tier,
      political_lean: Number(f.political_lean),
      source_weight: Number(f.source_weight),
    })),
  });
}
