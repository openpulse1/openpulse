import { NextRequest, NextResponse } from 'next/server';
import { scheduledWork } from '@/lib/cron/scheduled-work';
import { loadEntities } from '@/lib/ai/keyword-classifier';
import { getKeywordClassifiedArticles, processArticle } from '@/lib/ai/llm-processor';
import { updateBaseline, detectShifts } from '@/lib/ai/narrative-shift';
import { detectCooccurrences } from '@/lib/ai/cooccurrence';
import { evaluateAlerts } from '@/lib/ai/alerts';
import { checkRateLimit, getClientIp } from '@/lib/redis/rate-limit';
import { verifyCronSecret } from '@/lib/auth/cron';
import { acquireCronExecution, completeCronExecution, CRON_JOB_KEYS } from '@/lib/cron/execution';

export const maxDuration = 300;

export async function GET(request: NextRequest) {
  if (!verifyCronSecret(request.headers.get('authorization'), request.headers.get('x-cron-secret'))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { allowed, resetAt } = await checkRateLimit(
    getClientIp(request),
    'sentiment-process',
    { failureMode: 'open' }
  );
  if (!allowed) {
    return NextResponse.json(
      { error: 'Rate limit exceeded' },
      { status: 429, headers: { 'Retry-After': String(resetAt - Math.floor(Date.now() / 1000)) } }
    );
  }

  return scheduledWork(CRON_JOB_KEYS.sentiment, 3600, async (supabase, deadline) => {

  const entities = await loadEntities(supabase);
  if (entities.length === 0) {
    return NextResponse.json({ error: 'No active entities found' }, { status: 500 });
  }

  const articles = await getKeywordClassifiedArticles(supabase, 25);

  let processed = 0;
  let succeeded = 0;
  let failed = 0;
  const errors: Array<{ article_id: string; error: string }> = [];

  for (const article of articles) {
    if (Date.now() >= deadline - 30_000) break;
    const result = await processArticle(article, entities, supabase);
    processed++;

    if (result.success) {
      succeeded++;
    } else {
      failed++;
      errors.push({ article_id: article.id, error: result.error ?? 'Unknown' });
    }
  }

  // Post-processing: detect co-occurrences for multi-entity articles
  // Re-fetch LLM-processed entity_mentions from DB (in-memory objects have pre-LLM data)
  let postErrors = 0;
  let cooccurrencesDetected = 0;
  const processedIds = articles.filter((_, i) => i < processed).map((a) => a.id);
  const { data: processedArticles } = processedIds.length > 0
    ? await supabase
        .from('articles')
        .select('id, title, content, entity_mentions')
        .in('id', processedIds)
        .eq('classifier_stage', 'llm')
    : { data: [] };

  for (const article of processedArticles ?? []) {
    if (Date.now() >= deadline) break;
    const mentions = article.entity_mentions as Array<{ entity_id: string; sentiment_score: number; confidence: number }>;
    if (mentions.length >= 2) {
      try {
        const cooccurrences = await detectCooccurrences(
          article.id,
          [article.title, article.content].filter(Boolean).join('\n\n'),
          mentions,
          'rss',
          supabase
        );
        cooccurrencesDetected += cooccurrences.length;
      } catch (err) {
        postErrors++;
        console.error(`[cooccurrence] Error for article ${article.id}:`, err instanceof Error ? err.message : err);
      }
    }
  }

  // Post-processing: update baselines and detect shifts for affected entities
  const affectedEntityIds = new Set<string>();
  for (const article of articles) {
    for (const mention of article.entity_mentions) {
      affectedEntityIds.add(mention.entity_id);
    }
  }

  let shiftsDetected = 0;
  for (const entityId of affectedEntityIds) {
    if (Date.now() >= deadline) break;
    const claim = await acquireCronExecution(supabase, `narrative:${entityId}`, {
      windowSeconds: 7200, leaseTtl: '6 minutes', callerTag: 'sentiment',
    });
    if (!claim.proceed) continue;
    try {
      await updateBaseline(entityId, supabase);
      const shifts = await detectShifts(entityId, supabase);
      shiftsDetected += shifts.length;
      for (const shift of shifts) {
        console.log(`[narrative] Shift detected: entity=${entityId} type=${shift.shift_type} tag="${shift.narrative_tag}" magnitude=${shift.magnitude}`);
      }
      const completion = await completeCronExecution(supabase, claim.handle, true);
      if (!completion.confirmed) throw new Error('NARRATIVE_COMPLETION_UNCONFIRMED');
    } catch (err) {
      postErrors++;
      await completeCronExecution(supabase, claim.handle, false, 'NARRATIVE_FAILED');
      console.error(`[narrative] Baseline/shift error for entity ${entityId}:`, err instanceof Error ? err.message : err);
    }
  }

  // Post-processing: evaluate alerts for affected entities
  let alertsTriggered = 0;
  for (const entityId of affectedEntityIds) {
    if (Date.now() >= deadline) break;
    try {
      const alertResults = await evaluateAlerts(entityId, supabase);
      alertsTriggered += alertResults.filter((r) => r.triggered).length;
    } catch (err) {
      postErrors++;
      console.error(`[alerts] Error evaluating alerts for entity ${entityId}:`, err instanceof Error ? err.message : err);
    }
  }

  return NextResponse.json({
    health: failed > 0 || postErrors > 0 || processed < articles.length || Date.now() >= deadline ? 'degraded' : 'healthy',
    post_processing_errors: postErrors,
    timestamp: new Date().toISOString(),
    articles_found: articles.length,
    articles_processed: processed,
    articles_succeeded: succeeded,
    articles_failed: failed,
    co_occurrences_detected: cooccurrencesDetected,
    shifts_detected: shiftsDetected,
    alerts_triggered: alertsTriggered,
    entities_analysed: affectedEntityIds.size,
    errors,
  });
  });
}

export const POST = GET;
