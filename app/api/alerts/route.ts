import { NextRequest, NextResponse } from 'next/server';
import { createAlert, getClientAlerts } from '@/lib/ai/alerts';
import { createServiceClient } from '@/lib/supabase/server';
import { verifyCronSecret } from '@/lib/auth/cron';
import { publicErrorResponse } from '@/lib/http/public-error';
import { validateWebhookUrl } from '@/lib/http/safe-webhook';

export async function GET(request: NextRequest) {
  if (!verifyCronSecret(request.headers.get('authorization'), request.headers.get('x-cron-secret'))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { searchParams } = new URL(request.url);
  const clientId = searchParams.get('client_id');

  if (!clientId) {
    return NextResponse.json({ error: 'client_id parameter required' }, { status: 400 });
  }

  const supabase = createServiceClient();

  try {
    const alerts = await getClientAlerts(clientId, supabase);
    return NextResponse.json({ client_id: clientId, alerts });
  } catch (err) {
    return publicErrorResponse({
      scope: 'alerts/list',
      code: 'ALERT_LIST_FAILED',
      cause: err,
    });
  }
}

export async function POST(request: NextRequest) {
  if (!verifyCronSecret(request.headers.get('authorization'), request.headers.get('x-cron-secret'))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const supabase = createServiceClient();

  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const required = ['client_id', 'entity_id', 'alert_name', 'condition_type', 'threshold_value'];
  for (const field of required) {
    if (!body[field]) {
      return NextResponse.json({ error: `Missing required field: ${field}` }, { status: 400 });
    }
  }

  if (body.delivery_webhook !== undefined && body.delivery_webhook !== null && body.delivery_webhook !== '') {
    try {
      if (typeof body.delivery_webhook !== 'string') throw new Error('WEBHOOK_URL_INVALID');
      validateWebhookUrl(body.delivery_webhook);
    } catch {
      return NextResponse.json({ error: 'delivery_webhook must be a public https URL' }, { status: 400 });
    }
  }

  try {
    const alert = await createAlert({
      client_id: body.client_id as string,
      entity_id: body.entity_id as string,
      alert_name: body.alert_name as string,
      condition_type: body.condition_type as string as import('@/types').AlertConditionType,
      threshold_value: Number(body.threshold_value),
      window_hours: body.window_hours ? Number(body.window_hours) : undefined,
      cooldown_minutes: body.cooldown_minutes ? Number(body.cooldown_minutes) : undefined,
      delivery_email: body.delivery_email as string | undefined,
      delivery_webhook: body.delivery_webhook as string | undefined,
      severity: body.severity as import('@/types').AlertSeverity | undefined,
    }, supabase);

    return NextResponse.json(alert, { status: 201 });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    const status = message.includes('not found') || message.includes('inactive') ? 400 : 500;
    return publicErrorResponse({
      scope: 'alerts/create',
      code: status === 400 ? 'INVALID_ALERT_REQUEST' : 'ALERT_CREATE_FAILED',
      status,
      cause: err,
    });
  }
}
