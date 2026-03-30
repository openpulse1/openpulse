import { NextResponse } from 'next/server';
import { getAuthenticatedClient } from '@/lib/auth/clerk';
import { createServiceClient } from '@/lib/supabase/server';

export async function GET() {
  const authed = await getAuthenticatedClient();
  if (!authed) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const db = createServiceClient();

  const { data: shifts, error } = await db
    .from('narrative_shifts')
    .select('id, entity_id, detected_at, shift_type, magnitude, baseline_score, current_score, narrative_tag, source_count, is_active')
    .eq('is_active', true)
    .order('detected_at', { ascending: false })
    .limit(20);

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  // Enrich with entity names
  const entityIds = [...new Set((shifts ?? []).map((s) => s.entity_id))];
  let nameMap = new Map<string, string>();
  if (entityIds.length > 0) {
    const { data: entities } = await db
      .from('entities')
      .select('id, name')
      .in('id', entityIds);
    nameMap = new Map((entities ?? []).map((e) => [e.id, e.name]));
  }

  const narratives = (shifts ?? []).map((s) => ({
    id: s.id,
    entity_id: s.entity_id,
    entity_name: nameMap.get(s.entity_id) ?? 'Unknown',
    detected_at: s.detected_at,
    shift_type: s.shift_type,
    magnitude: Number(s.magnitude),
    baseline_score: Number(s.baseline_score),
    current_score: Number(s.current_score),
    narrative_tag: s.narrative_tag,
    source_count: s.source_count ?? 0,
  }));

  return NextResponse.json({ narratives });
}
