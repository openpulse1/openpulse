import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';
import { verifyCronSecret } from '@/lib/auth/cron';

export async function GET(request: NextRequest) {
  if (!verifyCronSecret(request.headers.get('authorization'), request.headers.get('x-cron-secret'))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const supabase = createServiceClient();

  const { data: tripped } = await supabase
    .from('rss_feeds')
    .select('id, name, error_count')
    .gt('error_count', 0);

  if (!tripped || tripped.length === 0) {
    return NextResponse.json({ reset: 0, feeds: [] });
  }

  const ids = tripped.map((f) => f.id);

  await supabase
    .from('rss_feeds')
    .update({ error_count: 0, last_error: null })
    .in('id', ids);

  return NextResponse.json({
    reset: tripped.length,
    feeds: tripped.map((f) => `${f.name} (was ${f.error_count} errors)`),
  });
}
