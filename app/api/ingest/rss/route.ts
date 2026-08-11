import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';
import { fetchFeed, saveArticle, updateFeedStatus } from '@/lib/ingestion/rss';
import { checkRateLimit, getClientIp } from '@/lib/redis/rate-limit';
import { verifyCronSecret } from '@/lib/auth/cron';
import { classifyWithLLM } from '@/lib/ai/classifier';
import type { RssFeed } from '@/types';
import { publicErrorResponse } from '@/lib/http/public-error';

const CIRCUIT_BREAKER_THRESHOLD = 10;
const CIRCUIT_BREAKER_RESET_HOURS = 6;
const MAX_RESET_CYCLES = 3;

export const maxDuration = 300;

export async function GET(request: NextRequest) {
  if (!verifyCronSecret(request.headers.get('authorization'), request.headers.get('x-cron-secret'))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { allowed, resetAt } = await checkRateLimit(
    getClientIp(request),
    'ingest-rss',
    { failureMode: 'open' }
  );
  if (!allowed) {
    return NextResponse.json(
      { error: 'Rate limit exceeded' },
      { status: 429, headers: { 'Retry-After': String(resetAt - Math.floor(Date.now() / 1000)) } }
    );
  }

  const supabase = createServiceClient();

  const { data: feeds, error: feedsError } = await supabase
    .from('rss_feeds')
    .select('*')
    .eq('active', true);

  if (feedsError) {
    return publicErrorResponse({
      scope: 'ingest/rss',
      code: 'FEED_LOOKUP_FAILED',
      cause: feedsError,
    });
  }

  const results: Array<{
    feed: string;
    status: 'success' | 'skipped' | 'error';
    articles_found?: number;
    articles_saved?: number;
    reason?: string;
  }> = [];

  for (const feed of feeds as RssFeed[]) {
    // Circuit breaker: skip feeds with too many consecutive errors
    if (feed.error_count >= CIRCUIT_BREAKER_THRESHOLD) {
      // Auto-reset: if tripped_at is older than 6 hours, give the feed another chance
      const trippedAt = feed.circuit_breaker_tripped_at
        ? new Date(feed.circuit_breaker_tripped_at).getTime()
        : 0;
      const hoursSinceTrip = (Date.now() - trippedAt) / (1000 * 60 * 60);

      if (trippedAt > 0 && hoursSinceTrip < CIRCUIT_BREAKER_RESET_HOURS) {
        results.push({
          feed: feed.name,
          status: 'skipped',
          reason: `Circuit breaker: ${feed.error_count} errors, resets in ${Math.ceil(CIRCUIT_BREAKER_RESET_HOURS - hoursSinceTrip)}h`,
        });
        continue;
      }

      // Permanent retirement: a feed that has burned through MAX_RESET_CYCLES
      // full reset cycles without a single successful fetch is dead, not
      // flaky — deactivate it instead of retrying forever.
      const cycleCount = (feed.reset_cycle_count ?? 0) + 1;
      const lastSuccessMs = feed.last_fetched_at ? new Date(feed.last_fetched_at).getTime() : 0;
      const retryWindowMs = MAX_RESET_CYCLES * CIRCUIT_BREAKER_RESET_HOURS * 60 * 60 * 1000;
      const noSuccessInWindow = lastSuccessMs === 0 || Date.now() - lastSuccessMs > retryWindowMs;

      if (cycleCount >= MAX_RESET_CYCLES && noSuccessInWindow) {
        console.log(`[rss] Auto-retiring ${feed.name}: ${cycleCount} circuit-breaker cycles with zero successful fetches`);
        await supabase
          .from('rss_feeds')
          .update({
            active: false,
            reset_cycle_count: cycleCount,
            last_error: `Auto-retired after ${cycleCount} failed circuit-breaker cycles`,
          })
          .eq('id', feed.id);

        results.push({
          feed: feed.name,
          status: 'skipped',
          reason: `Auto-retired after ${cycleCount} failed circuit-breaker cycles`,
        });
        continue;
      }

      // Auto-reset: clear error state and retry
      console.log(`[rss] Auto-resetting circuit breaker for ${feed.name} (tripped ${Math.round(hoursSinceTrip)}h ago, cycle ${cycleCount})`);
      await supabase
        .from('rss_feeds')
        .update({ error_count: 0, last_error: null, circuit_breaker_tripped_at: null, reset_cycle_count: cycleCount })
        .eq('id', feed.id);
      feed.error_count = 0;
    }

    try {
      const items = await fetchFeed(feed);
      let saved = 0;
      let discarded = 0;

      for (const item of items) {
        const result = await saveArticle(item, feed.id, supabase);
        if (result.saved) {
          saved++;
          // Fire-and-forget LLM classification for newly saved articles
          classifyWithLLM(item.title, item.content ?? '').then(async (classification) => {
            if (classification.entities.length > 0 || classification.isRelevant) {
              await supabase
                .from('articles')
                .update({
                  dominant_themes: classification.topics,
                  classifier_stage: 'llm',
                  classifier_confidence: Math.abs(classification.sentiment),
                  model_used: 'llama-3.3-70b-versatile',
                  metadata: { llm_classification: classification },
                })
                .eq('url_hash', result.urlHash);
            }
          }).catch((err) => {
            console.error('[rss] LLM classification failed for', item.title, err);
          });
        } else if (result.reason === 'discarded') {
          discarded++;
        }
      }

      console.log(`[rss] Feed complete: fetched=${items.length} saved=${saved} discarded=${discarded}`);

      await updateFeedStatus(feed.id, true, supabase);

      // A successful fetch proves the feed is alive — clear its cycle count
      if ((feed.reset_cycle_count ?? 0) > 0) {
        await supabase
          .from('rss_feeds')
          .update({ reset_cycle_count: 0 })
          .eq('id', feed.id);
      }

      results.push({
        feed: feed.name,
        status: 'success',
        articles_found: items.length,
        articles_saved: saved,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      await updateFeedStatus(feed.id, false, supabase, message);

      results.push({
        feed: feed.name,
        status: 'error',
        reason: 'FEED_FETCH_FAILED',
      });
    }
  }

  const summary = {
    timestamp: new Date().toISOString(),
    feeds_processed: results.filter((r) => r.status === 'success').length,
    feeds_skipped: results.filter((r) => r.status === 'skipped').length,
    feeds_errored: results.filter((r) => r.status === 'error').length,
    total_articles_saved: results.reduce((sum, r) => sum + (r.articles_saved ?? 0), 0),
    details: results,
  };

  return NextResponse.json(summary);
}

export const POST = GET;
