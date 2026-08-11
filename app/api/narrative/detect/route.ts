import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';
import { updateBaseline, detectShifts } from '@/lib/ai/narrative-shift';
import { verifyCronSecret } from '@/lib/auth/cron';
import { publicErrorResponse } from '@/lib/http/public-error';

export const maxDuration = 300;

export async function GET(request: NextRequest) {
  if (!verifyCronSecret(request.headers.get('authorization'), request.headers.get('x-cron-secret'))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const supabase = createServiceClient();

  const { data: entities, error } = await supabase
    .from('entities')
    .select('id')
    .eq('active', true);

  if (error) {
    return publicErrorResponse({
      scope: 'narrative/detect',
      code: 'ENTITY_LOOKUP_FAILED',
      cause: error,
    });
  }

  let entitiesChecked = 0;
  let shiftsDetected = 0;
  let shiftsResolved = 0;

  for (const entity of entities ?? []) {
    try {
      await updateBaseline(entity.id, supabase);
      const shifts = await detectShifts(entity.id, supabase);
      shiftsDetected += shifts.length;
      entitiesChecked++;
    } catch (err) {
      console.error(`[narrative/detect] Error for entity ${entity.id}:`, err instanceof Error ? err.message : err);
    }
  }

  // Count resolved shifts (those resolved in this run)
  const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1000).toISOString();
  const { data: resolved } = await supabase
    .from('narrative_shifts')
    .select('id')
    .eq('is_active', false)
    .gte('resolved_at', fiveMinutesAgo);

  shiftsResolved = resolved?.length ?? 0;

  return NextResponse.json({
    entities_checked: entitiesChecked,
    shifts_detected: shiftsDetected,
    shifts_resolved: shiftsResolved,
  });
}

export const POST = GET;
