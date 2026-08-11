import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';
import { evaluateAlerts } from '@/lib/ai/alerts';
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
      scope: 'alerts/evaluate',
      code: 'ENTITY_LOOKUP_FAILED',
      cause: error,
    });
  }

  let entitiesChecked = 0;
  let alertsEvaluated = 0;
  let alertsTriggered = 0;
  const deliveryResults: Array<{ entity_id: string; triggered: number }> = [];

  for (const entity of entities ?? []) {
    try {
      const results = await evaluateAlerts(entity.id, supabase);
      entitiesChecked++;
      alertsEvaluated += results.length;
      const triggered = results.filter((r) => r.triggered).length;
      alertsTriggered += triggered;
      if (triggered > 0) {
        deliveryResults.push({ entity_id: entity.id, triggered });
      }
    } catch (err) {
      console.error(`[alerts/evaluate] Error for entity ${entity.id}:`, err instanceof Error ? err.message : err);
    }
  }

  return NextResponse.json({
    entities_checked: entitiesChecked,
    alerts_evaluated: alertsEvaluated,
    alerts_triggered: alertsTriggered,
    delivery_results: deliveryResults,
  });
}

export const POST = GET;
