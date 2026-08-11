import { NextRequest, NextResponse } from 'next/server';
import { getAlertHistory } from '@/lib/ai/alerts';
import { createServiceClient } from '@/lib/supabase/server';
import { verifyCronSecret } from '@/lib/auth/cron';
import { publicErrorResponse } from '@/lib/http/public-error';

export async function GET(request: NextRequest) {
  if (!verifyCronSecret(request.headers.get('authorization'), request.headers.get('x-cron-secret'))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { searchParams } = new URL(request.url);
  const clientId = searchParams.get('client_id');
  const days = Number(searchParams.get('days') ?? 7);

  if (!clientId) {
    return NextResponse.json({ error: 'client_id parameter required' }, { status: 400 });
  }

  const supabase = createServiceClient();

  try {
    const events = await getAlertHistory(clientId, days, supabase);
    return NextResponse.json({ client_id: clientId, days, events });
  } catch (err) {
    return publicErrorResponse({
      scope: 'alerts/history',
      code: 'ALERT_HISTORY_FAILED',
      cause: err,
    });
  }
}
