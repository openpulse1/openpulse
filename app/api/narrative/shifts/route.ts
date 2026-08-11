import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';
import { verifyCronSecret } from '@/lib/auth/cron';
import { publicErrorResponse } from '@/lib/http/public-error';

export async function GET(request: NextRequest) {
  if (!verifyCronSecret(request.headers.get('authorization'), request.headers.get('x-cron-secret'))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const supabase = createServiceClient();
  const url = new URL(request.url);
  const entityId = url.searchParams.get('entity_id');
  const activeOnly = url.searchParams.get('active_only') !== 'false';

  let query = supabase
    .from('narrative_shifts')
    .select('*, entities(name)')
    .order('detected_at', { ascending: false })
    .limit(100);

  if (entityId) {
    query = query.eq('entity_id', entityId);
  }

  if (activeOnly) {
    query = query.eq('is_active', true);
  }

  const { data, error } = await query;

  if (error) {
    return publicErrorResponse({
      scope: 'narrative/shifts',
      code: 'NARRATIVE_LOOKUP_FAILED',
      cause: error,
    });
  }

  return NextResponse.json({
    shifts: data ?? [],
    total: data?.length ?? 0,
  });
}
