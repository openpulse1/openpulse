import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';
import { getEntityRelationships } from '@/lib/ai/cooccurrence';
import { verifyCronSecret } from '@/lib/auth/cron';

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  if (!verifyCronSecret(request.headers.get('authorization'), request.headers.get('x-cron-secret'))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { id: entityId } = await params;
  const { searchParams } = new URL(request.url);
  const days = Number(searchParams.get('days') ?? 30);
  const limit = Number(searchParams.get('limit') ?? 10);

  const supabase = createServiceClient();

  // Verify entity exists
  const { data: entity, error } = await supabase
    .from('entities')
    .select('id, name')
    .eq('id', entityId)
    .single();

  if (error || !entity) {
    return NextResponse.json({ error: 'Entity not found' }, { status: 404 });
  }

  const relationships = await getEntityRelationships(entityId, days, limit, supabase);

  // Count total articles analysed for this entity in the period
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
  const { count } = await supabase
    .from('entity_cooccurrences')
    .select('id', { count: 'exact', head: true })
    .or(`entity_a_id.eq.${entityId},entity_b_id.eq.${entityId}`)
    .gte('detected_at', since);

  return NextResponse.json({
    entity_id: entityId,
    entity_name: entity.name,
    relationships,
    total_articles_analysed: count ?? 0,
  });
}
