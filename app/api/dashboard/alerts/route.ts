import { NextResponse } from 'next/server';
import { getAuthenticatedClient } from '@/lib/auth/clerk';
import { createServiceClient } from '@/lib/supabase/server';
import { publicErrorResponse } from '@/lib/http/public-error';

export async function GET() {
  const authed = await getAuthenticatedClient();
  if (!authed) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const db = createServiceClient();

  // Get alert rules for this client
  const { data: alertRules, error: rulesError } = await db
    .from('alerts')
    .select('id, alert_name, entity_id, condition_type, threshold_value, last_triggered_at, is_active, severity')
    .eq('client_id', authed.clientId)
    .order('created_at', { ascending: false });

  if (rulesError) {
    return publicErrorResponse({
      scope: 'dashboard/alerts',
      code: 'ALERT_LOOKUP_FAILED',
      cause: rulesError,
    });
  }

  // Enrich with entity names
  const entityIds = [...new Set((alertRules ?? []).map((a) => a.entity_id))];
  let nameMap = new Map<string, string>();
  if (entityIds.length > 0) {
    const { data: entities } = await db
      .from('entities')
      .select('id, name')
      .in('id', entityIds);
    nameMap = new Map((entities ?? []).map((e) => [e.id, e.name]));
  }

  const rules = (alertRules ?? []).map((r) => ({
    ...r,
    entity_name: nameMap.get(r.entity_id) ?? 'Unknown',
  }));

  // Get recent alert events
  const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  const alertIds = (alertRules ?? []).map((a) => a.id);

  let alerts: Array<{
    id: string;
    severity: string;
    entity_name: string;
    condition_type: string;
    description: string;
    triggered_at: string;
  }> = [];

  if (alertIds.length > 0) {
    const { data: events } = await db
      .from('alert_events')
      .select('id, alert_id, entity_id, condition_type, actual_value, triggered_at')
      .in('alert_id', alertIds)
      .gte('triggered_at', sevenDaysAgo)
      .order('triggered_at', { ascending: false })
      .limit(20);

    alerts = (events ?? []).map((e) => {
      const rule = (alertRules ?? []).find((r) => r.id === e.alert_id);
      const actualVal = typeof e.actual_value === 'number' ? e.actual_value.toFixed(2) : String(e.actual_value ?? '');
      return {
        id: e.id,
        severity: rule?.severity ?? 'medium',
        entity_name: nameMap.get(e.entity_id) ?? 'Unknown',
        condition_type: e.condition_type,
        description: `${(e.condition_type ?? '').replace(/_/g, ' ')} threshold reached (${actualVal})`,
        triggered_at: e.triggered_at,
      };
    });
  }

  return NextResponse.json({ rules, alerts });
}
