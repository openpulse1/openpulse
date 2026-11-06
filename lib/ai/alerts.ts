import type { SupabaseClient } from '@supabase/supabase-js';
import { createServiceClient } from '@/lib/supabase/server';
import { getWeightedSentiment } from '@/lib/ai/sentiment';
import { acquireCronExecution, completeCronExecution } from '@/lib/cron/execution';
import { postWebhook } from '@/lib/http/safe-webhook';
import type {
  Alert,
  AlertEvent,
  AlertResult,
  CreateAlertParams,
  Client,
  Entity,
  DeliveryStatus,
} from '@/types';

// ============================================================
// Function 1: evaluateAlerts
// ============================================================

export async function evaluateAlerts(
  entityId: string,
  supabase?: SupabaseClient,
  scheduled?: { ledger: SupabaseClient; window: string; deadline?: number }
): Promise<AlertResult[]> {
  const db = supabase ?? createServiceClient();
  const results: AlertResult[] = [];
  let failures = 0;
  const deadline = scheduled?.deadline ?? Date.now() + 220_000;
  const ledger = scheduled?.ledger ?? db;

  // Load all active alerts for this entity
  const alerts: Alert[] = [];
  for (let offset = 0; ; offset += 500) {
    const { data, error } = await db.from('alerts').select('*').eq('entity_id', entityId)
      .eq('is_active', true).order('id').range(offset, offset + 499);
    if (error) throw error;
    alerts.push(...(data ?? []) as Alert[]);
    if (!data || data.length < 500) break;
  }

  if (alerts.length === 0) return [];

  for (const alert of alerts) {
    if (Date.now() >= deadline) { failures++; break; }
    let handle;
    try {
      {
        const claim = await acquireCronExecution(ledger, `alert:${alert.id}`, {
          windowSeconds: 7200, leaseTtl: '6 minutes', maxAttempts: 1, callerTag: 'alert-evaluation',
        });
        if (!claim.proceed) {
          if (claim.skip.reason !== 'already_succeeded') failures++;
          continue;
        }
        handle = claim.handle;
        if (scheduled && handle.scheduledWindow !== scheduled.window) throw new Error('WINDOW_CHANGED');
      }
      const result = await evaluateSingleAlert(alert as Alert, entityId, db);
      results.push(result);

      if (result.triggered && result.event_id) {
        // Deliver the alert
        const { data: event, error: queryError2 } = await db
          .from('alert_events')
          .select('*')
          .eq('id', result.event_id)
          .single();
        if (queryError2) throw queryError2;

        const { data: entity, error: queryError3 } = await db
          .from('entities')
          .select('*')
          .eq('id', entityId)
          .single();
        if (queryError3) throw queryError3;

        let client: Client | null = null;
        if (alert.client_id) {
          const { data: c, error: queryError4 } = await db
            .from('clients')
            .select('*')
            .eq('id', alert.client_id)
            .maybeSingle();
          if (queryError4) throw queryError4;
          client = c as Client | null;
        }

        if (!event || !entity) throw new Error('DELIVERY_CONTEXT_MISSING');
        if (event && entity) {
          const delivery = await deliverAlert(
            event as AlertEvent,
            alert as Alert,
            entity as Entity,
            client,
            db
          );
          if (delivery === 'failed' || delivery === 'pending') throw new Error('DELIVERY_FAILED');
        }
      }
      if (handle) {
        const completion = await completeCronExecution(ledger, handle, true);
        if (!completion.confirmed) throw new Error('COMPLETION_UNCONFIRMED');
      }
    } catch {
      failures++;
      if (handle) await completeCronExecution(ledger, handle, false, 'ALERT_FAILED');
    }
  }

  if (failures) throw new Error('ALERT_EVALUATION_INCOMPLETE');
  return results;
}

async function evaluateSingleAlert(
  alert: Alert,
  entityId: string,
  db: SupabaseClient
): Promise<AlertResult> {
  const base: AlertResult = {
    alert_id: alert.id,
    entity_id: entityId,
    condition_type: alert.condition_type,
    triggered: false,
    actual_value: 0,
    threshold_value: Number(alert.threshold_value ?? 0),
  };

  // Check cooldown
  if (alert.last_triggered_at) {
    const cooldownMs = (alert.cooldown_minutes ?? 60) * 60 * 1000;
    const lastTriggered = new Date(alert.last_triggered_at).getTime();
    if (Date.now() - lastTriggered < cooldownMs) {
      return base; // Still in cooldown
    }
  }

  const windowDays = Math.max((alert.window_hours ?? 24) / 24, 1 / 24);
  let actualValue = 0;
  let triggered = false;

  switch (alert.condition_type) {
    case 'sentiment_below': {
      const sentiment = await getWeightedSentiment(entityId, windowDays, db);
      actualValue = sentiment.weighted_score;
      triggered = actualValue < Number(alert.threshold_value ?? 0);
      break;
    }

    case 'sentiment_above': {
      const sentiment = await getWeightedSentiment(entityId, windowDays, db);
      actualValue = sentiment.weighted_score;
      triggered = actualValue > Number(alert.threshold_value ?? 0);
      break;
    }

    case 'volume_spike': {
      const since = new Date(Date.now() - (alert.window_hours ?? 24) * 60 * 60 * 1000).toISOString();
      // Filter articles by entity via JSONB entity_mentions containment
      const { count: currentCount, error: queryError5 } = await db
        .from('articles')
        .select('id', { count: 'exact', head: true })
        .gte('created_at', since)
        .neq('platform', 'bluesky')
        .filter('entity_mentions', 'cs', JSON.stringify([{ entity_id: entityId }]));
      if (queryError5) throw queryError5;

      // Get 7-day average volume for this entity
      const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
      const { data: scores, error: queryError6 } = await db
        .from('sentiment_scores')
        .select('sample_count')
        .eq('entity_id', entityId)
        .gte('period_start', sevenDaysAgo);
      if (queryError6) throw queryError6;

      const totalSamples = (scores ?? []).reduce((sum, s) => sum + Number(s.sample_count), 0);
      const avgDailyVolume = totalSamples / 7;
      const windowVolume = avgDailyVolume * ((alert.window_hours ?? 24) / 24);

      actualValue = windowVolume > 0 ? (currentCount ?? 0) / windowVolume : 0;
      triggered = actualValue > Number(alert.threshold_value ?? 2);
      break;
    }

    case 'volume_drop': {
      const since = new Date(Date.now() - (alert.window_hours ?? 24) * 60 * 60 * 1000).toISOString();
      // Filter articles by entity via JSONB entity_mentions containment
      const { count: currentCount, error: queryError7 } = await db
        .from('articles')
        .select('id', { count: 'exact', head: true })
        .gte('created_at', since)
        .neq('platform', 'bluesky')
        .filter('entity_mentions', 'cs', JSON.stringify([{ entity_id: entityId }]));
      if (queryError7) throw queryError7;

      const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
      const { data: scores, error: queryError8 } = await db
        .from('sentiment_scores')
        .select('sample_count')
        .eq('entity_id', entityId)
        .gte('period_start', sevenDaysAgo);
      if (queryError8) throw queryError8;

      const totalSamples = (scores ?? []).reduce((sum, s) => sum + Number(s.sample_count), 0);
      const avgDailyVolume = totalSamples / 7;
      const windowVolume = avgDailyVolume * ((alert.window_hours ?? 24) / 24);

      actualValue = windowVolume > 0 ? (currentCount ?? 0) / windowVolume : 0;
      triggered = actualValue < 1 / Number(alert.threshold_value ?? 2);
      break;
    }

    case 'narrative_shift': {
      const lastCheck = alert.last_triggered_at ?? new Date(0).toISOString();
      const { data: shifts, error: queryError9 } = await db
        .from('narrative_shifts')
        .select('id')
        .eq('entity_id', entityId)
        .eq('is_active', true)
        .gt('detected_at', lastCheck);
      if (queryError9) throw queryError9;

      actualValue = (shifts ?? []).length;
      triggered = actualValue > 0;
      break;
    }

    case 'new_cooccurrence': {
      const lastCheck = alert.last_triggered_at ?? new Date(0).toISOString();
      const { data: asEntityA, error: queryError10 } = await db
        .from('entity_cooccurrences')
        .select('id')
        .eq('entity_a_id', entityId)
        .gt('detected_at', lastCheck);
      if (queryError10) throw queryError10;

      const { data: asEntityB, error: queryError11 } = await db
        .from('entity_cooccurrences')
        .select('id')
        .eq('entity_b_id', entityId)
        .gt('detected_at', lastCheck);
      if (queryError11) throw queryError11;

      actualValue = (asEntityA ?? []).length + (asEntityB ?? []).length;
      triggered = actualValue >= Number(alert.threshold_value ?? 1);
      break;
    }

    case 'source_credibility_drop': {
      const since = new Date(Date.now() - (alert.window_hours ?? 24) * 60 * 60 * 1000).toISOString();
      const { data: articles, error: queryError12 } = await db
        .from('articles')
        .select('source_feed_id')
        .gte('created_at', since)
        .neq('platform', 'bluesky')
        .filter('entity_mentions', 'cs', JSON.stringify([{ entity_id: entityId }]));
      if (queryError12) throw queryError12;

      const feedIds = [...new Set((articles ?? []).map((a) => a.source_feed_id).filter(Boolean))];
      if (feedIds.length > 0) {
        const { data: feeds, error: queryError13 } = await db
          .from('rss_feeds')
          .select('credibility_tier')
          .in('id', feedIds);
        if (queryError13) throw queryError13;

        const tiers = (feeds ?? []).map((f) => Number(f.credibility_tier));
        actualValue = tiers.length > 0 ? tiers.reduce((a, b) => a + b, 0) / tiers.length : 0;
        triggered = actualValue < Number(alert.threshold_value ?? 2);
      }
      break;
    }
  }

  if (!triggered) {
    return { ...base, actual_value: actualValue };
  }

  // Get article count for context (entity-scoped)
  const recentSince = new Date(Date.now() - (alert.window_hours ?? 24) * 60 * 60 * 1000).toISOString();
  const { count: articleCount, error: queryError14 } = await db
    .from('articles')
    .select('id', { count: 'exact', head: true })
    .gte('created_at', recentSince)
    .filter('entity_mentions', 'cs', JSON.stringify([{ entity_id: entityId }]));
  if (queryError14) throw queryError14;

  // Insert alert event
  const { data: event, error: queryError15 } = await db
    .from('alert_events')
    .insert({
      alert_id: alert.id,
      entity_id: entityId,
      condition_type: alert.condition_type,
      threshold_value: Number(alert.threshold_value ?? 0),
      actual_value: Math.round(actualValue * 100) / 100,
      article_count: articleCount ?? 0,
      delivery_status: 'pending',
    })
    .select('id')
    .single();
  if (queryError15) throw queryError15;
  if (!event) throw new Error('EVENT_INSERT_UNCONFIRMED');

  // Update alert metadata
  const { error: metadataError } = await db
    .from('alerts')
    .update({
      last_triggered_at: new Date().toISOString(),
      trigger_count: (alert.trigger_count ?? 0) + 1,
    })
    .eq('id', alert.id);
  if (metadataError) throw metadataError;

  return {
    ...base,
    triggered: true,
    actual_value: actualValue,
    event_id: event?.id,
  };
}

// ============================================================
// Function 2: deliverAlert
// ============================================================

export async function deliverAlert(
  alertEvent: AlertEvent,
  alert: Alert,
  entity: Entity,
  client: Client | null,
  supabase?: SupabaseClient
): Promise<DeliveryStatus> {
  const db = supabase ?? createServiceClient();
  let status: DeliveryStatus = 'pending';
  let error: string | null = null;
  let deliveryFailed = false;

  // Email delivery via Resend
  if (alert.delivery_email && process.env.RESEND_API_KEY) {
    try {
      const response = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        signal: AbortSignal.timeout(15_000),
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${process.env.RESEND_API_KEY}`,
        },
        body: JSON.stringify({
          from: 'alerts@openpulse.co.za',
          to: alert.delivery_email,
          subject: `[OpenPulse Alert] ${entity.name} — ${alert.condition_type}`,
          text: buildAlertEmailBody(alertEvent, alert, entity),
        }),
      });

      if (response.ok) {
        status = 'sent';
      } else {
        status = 'failed';
        deliveryFailed = true;
        error = `Email provider status: ${response.status}`;
      }
    } catch {
      status = 'failed';
      deliveryFailed = true;
      error = 'EMAIL_DELIVERY_FAILED';
    }
  }

  if (alert.delivery_email && !process.env.RESEND_API_KEY) { deliveryFailed = true; error = 'EMAIL_NOT_CONFIGURED'; }

  // Webhook delivery
  if (alert.delivery_webhook) {
    try {
      const payload = {
        entity: { id: entity.id, name: entity.name, type: entity.type },
        condition: alert.condition_type,
        actual_value: alertEvent.actual_value,
        threshold: alertEvent.threshold_value,
        triggered_at: alertEvent.triggered_at,
        articles: [],
      };

      // Public HTTPS only, DNS-pinned, redirects refused (shared remote-URL rules).
      const response = await postWebhook(alert.delivery_webhook, payload, { timeoutMs: 15_000 });

      if (response.status >= 200 && response.status < 300) {
        status = 'sent';
      } else {
        status = 'failed';
        deliveryFailed = true;
        error = `Webhook error: ${response.status}`;
      }
    } catch {
      status = 'failed';
      deliveryFailed = true;
      error = 'WEBHOOK_DELIVERY_FAILED';
    }
  }

  // If no delivery method configured, mark as suppressed
  if (!alert.delivery_email && !alert.delivery_webhook) {
    status = 'suppressed';
  }

  if (deliveryFailed) status = 'failed';

  // Update event status
  const { error: statusError } = await db
    .from('alert_events')
    .update({
      delivery_status: status,
      delivery_error: error,
    })
    .eq('id', alertEvent.id);
  if (statusError) throw statusError;
  return status;
}

function buildAlertEmailBody(
  event: AlertEvent,
  alert: Alert,
  entity: Entity
): string {
  return `OpenPulse Alert Triggered

Entity: ${entity.name}
Condition: ${alert.condition_type}
Alert: ${alert.alert_name}

Threshold: ${event.threshold_value}
Actual Value: ${event.actual_value}
Triggered At: ${event.triggered_at}
Articles in Window: ${event.article_count ?? 0}

View your dashboard for more details.
---
OpenPulse — SA Public Sentiment Intelligence`;
}

// ============================================================
// Function 3: createAlert
// ============================================================

export async function createAlert(
  params: CreateAlertParams,
  supabase?: SupabaseClient
): Promise<Alert> {
  const db = supabase ?? createServiceClient();

  // Validate client exists and is active
  const { data: client, error: clientErr } = await db
    .from('clients')
    .select('id, is_active, entity_limit')
    .eq('id', params.client_id)
    .single();

  if (clientErr || !client) {
    throw new Error('Client not found');
  }
  if (!client.is_active) {
    throw new Error('Client is inactive');
  }

  // Validate threshold_value for sentiment conditions
  if (
    (params.condition_type === 'sentiment_below' || params.condition_type === 'sentiment_above') &&
    (params.threshold_value < -1.0 || params.threshold_value > 1.0)
  ) {
    throw new Error('threshold_value must be between -1.0 and 1.0 for sentiment conditions');
  }

  // Validate entity exists
  const { data: entity, error: entityErr } = await db
    .from('entities')
    .select('id')
    .eq('id', params.entity_id)
    .single();

  if (entityErr || !entity) {
    throw new Error('Entity not found');
  }

  // Insert alert
  const { data: alert, error: insertErr } = await db
    .from('alerts')
    .insert({
      client_id: params.client_id,
      entity_id: params.entity_id,
      alert_name: params.alert_name,
      alert_type: 'threshold_breach',
      condition_type: params.condition_type,
      threshold_value: params.threshold_value,
      window_hours: params.window_hours ?? 24,
      cooldown_minutes: params.cooldown_minutes ?? 60,
      delivery_email: params.delivery_email,
      delivery_webhook: params.delivery_webhook,
      severity: params.severity ?? 'medium',
      title: params.alert_name,
      is_active: true,
      trigger_count: 0,
    })
    .select()
    .single();

  if (insertErr || !alert) {
    throw new Error(`Failed to create alert: ${insertErr?.message ?? 'unknown error'}`);
  }

  return alert as Alert;
}

// ============================================================
// Function 4: getClientAlerts
// ============================================================

export async function getClientAlerts(
  clientId: string,
  supabase?: SupabaseClient
): Promise<Alert[]> {
  const db = supabase ?? createServiceClient();

  const { data, error } = await db
    .from('alerts')
    .select('*')
    .eq('client_id', clientId)
    .order('created_at', { ascending: false });

  if (error) throw error;
  return (data ?? []) as Alert[];
}

// ============================================================
// Function 5: getAlertHistory
// ============================================================

export async function getAlertHistory(
  clientId: string,
  days: number = 7,
  supabase?: SupabaseClient
): Promise<AlertEvent[]> {
  const db = supabase ?? createServiceClient();
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();

  // Get alert IDs for this client
  const { data: clientAlerts } = await db
    .from('alerts')
    .select('id')
    .eq('client_id', clientId);

  const alertIds = (clientAlerts ?? []).map((a) => a.id);
  if (alertIds.length === 0) return [];

  const { data, error } = await db
    .from('alert_events')
    .select('*')
    .in('alert_id', alertIds)
    .gte('triggered_at', since)
    .order('triggered_at', { ascending: false });

  if (error) throw error;
  return (data ?? []) as AlertEvent[];
}
