import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';
import { getEntityRelationships } from '@/lib/ai/cooccurrence';
import { verifyCronSecret } from '@/lib/auth/cron';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  if (!verifyCronSecret(request.headers.get('authorization'), request.headers.get('x-cron-secret'))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { id: entityId } = await params;
  if (!UUID_RE.test(entityId)) {
    return NextResponse.json({ error: 'Invalid entity id' }, { status: 400 });
  }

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
  const [asEntityA, asEntityB] = await Promise.all([
    supabase
      .from('entity_cooccurrences')
      .select('id', { count: 'exact', head: true })
      .eq('entity_a_id', entityId)
      .gte('detected_at', since),
    supabase
      .from('entity_cooccurrences')
      .select('id', { count: 'exact', head: true })
      .eq('entity_b_id', entityId)
      .gte('detected_at', since),
  ]);

  return NextResponse.json({
    entity_id: entityId,
    entity_name: entity.name,
    relationships,
    total_articles_analysed: (asEntityA.count ?? 0) + (asEntityB.count ?? 0),
  });
}
