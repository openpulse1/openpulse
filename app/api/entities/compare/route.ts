import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';
import { getRelationshipMatrix } from '@/lib/ai/cooccurrence';
import { verifyCronSecret } from '@/lib/auth/cron';

export async function GET(request: NextRequest) {
  if (!verifyCronSecret(request.headers.get('authorization'), request.headers.get('x-cron-secret'))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { searchParams } = new URL(request.url);
  const entityIdsParam = searchParams.get('entity_ids');

  if (!entityIdsParam) {
    return NextResponse.json({ error: 'entity_ids parameter required (comma-separated)' }, { status: 400 });
  }

  const entityIds = entityIdsParam.split(',').map((id) => id.trim()).filter(Boolean);

  if (entityIds.length < 2) {
    return NextResponse.json({ error: 'At least 2 entity IDs required' }, { status: 400 });
  }

  if (entityIds.length > 5) {
    return NextResponse.json({ error: 'Maximum 5 entity IDs allowed' }, { status: 400 });
  }

  const supabase = createServiceClient();

  // Verify all entities exist
  const { data: entities } = await supabase
    .from('entities')
    .select('id')
    .in('id', entityIds);

  const foundIds = new Set((entities ?? []).map((e) => e.id));
  const missing = entityIds.filter((id) => !foundIds.has(id));

  if (missing.length > 0) {
    return NextResponse.json({ error: `Entities not found: ${missing.join(', ')}` }, { status: 404 });
  }

  const matrix = await getRelationshipMatrix(entityIds, supabase);

  return NextResponse.json(matrix);
}
