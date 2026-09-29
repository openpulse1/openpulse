import { CRON_JOB_KEYS } from '@/lib/cron/execution';
import { NextRequest, NextResponse } from 'next/server';
import { scheduledWork } from '@/lib/cron/scheduled-work';
import {
  loadEntities,
  classifyArticle,
  getUnprocessedArticles,
  updateArticleClassification,
  matchesContextKeywords,
} from '@/lib/ai/keyword-classifier';
import { checkRateLimit, getClientIp } from '@/lib/redis/rate-limit';
import { verifyCronSecret } from '@/lib/auth/cron';

export const maxDuration = 300;

/**
 * Scheduled keyword classification — now a REPAIR AND SWEEP path.
 *
 * RSS ingestion classifies inline, in the same write that stores the article,
 * so a healthy run leaves nothing here to do. This still matters for:
 *   - articles stored while entities could not be loaded, or whose
 *     classification threw, which land as 'unprocessed' on purpose;
 *   - every other ingestion path that has not adopted inline classification;
 *   - a keyword expansion, where previously-seen articles need re-checking.
 *
 * It is deliberately unchanged: it reads only 'unprocessed' articles, so it
 * cannot overwrite a classification an ingestion run already made.
 */

export async function GET(request: NextRequest) {
  if (!verifyCronSecret(request.headers.get('authorization'), request.headers.get('x-cron-secret'))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { allowed, resetAt } = await checkRateLimit(
    getClientIp(request),
    'classify-keyword',
    { failureMode: 'open' }
  );
  if (!allowed) {
    return NextResponse.json(
      { error: 'Rate limit exceeded' },
      { status: 429, headers: { 'Retry-After': String(resetAt - Math.floor(Date.now() / 1000)) } }
    );
  }

  return scheduledWork(CRON_JOB_KEYS.keyword, 3600, async (supabase, deadline) => {

  const entities = await loadEntities(supabase);
  if (entities.length === 0) {
    return NextResponse.json({ error: 'No active entities found' }, { status: 500 });
  }

  let totalProcessed = 0;
  let totalMatched = 0;
  let totalNoMatch = 0;
  let totalErrors = 0;

  // Process in batches until no unprocessed articles remain
  const seen = new Set<string>();
  for (let batch = 0; batch < 10 && Date.now() < deadline; batch++) {
    const articles = await getUnprocessedArticles(supabase);
    if (articles.length === 0) {
      break;
    }

    let advanced = 0;
    for (const article of articles) {
      if (seen.has(article.id) || Date.now() >= deadline) continue;
      seen.add(article.id); advanced++;
      try {
        const mentions = classifyArticle(
          article.title,
          article.summary,
          article.content,
          entities
        );

        // Check context keywords for articles with no entity match
        const searchText = [article.title, article.summary, article.content].filter(Boolean).join(' ');
        const contextMatch = mentions.length === 0 && matchesContextKeywords(searchText);

        await updateArticleClassification(article.id, mentions, supabase, contextMatch);
        totalProcessed++;

        if (mentions.length > 0 || contextMatch) {
          totalMatched++;
        } else {
          totalNoMatch++;
        }
      } catch {
        totalErrors++;
      }
    }

    // If we got fewer than 50, there are no more
    if (articles.length < 50 || advanced === 0) {
      break;
    }
  }

  return NextResponse.json({
    health: totalErrors > 0 || Date.now() >= deadline ? 'degraded' : 'healthy',
    timestamp: new Date().toISOString(),
    entities_loaded: entities.length,
    articles_processed: totalProcessed,
    articles_matched: totalMatched,
    articles_no_match: totalNoMatch,
    errors: totalErrors,
  });
  });
}

export const POST = GET;
