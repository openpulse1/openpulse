import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';
import {
  loadEntities,
  classifyArticle,
  getUnprocessedArticles,
  updateArticleClassification,
} from '@/lib/ai/keyword-classifier';
import { checkRateLimit, getClientIp } from '@/lib/redis/rate-limit';

export async function GET(request: NextRequest) {
  const cronSecret = request.headers.get('x-cron-secret');
  if (cronSecret !== process.env.CRON_SECRET) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { allowed, remaining, resetAt } = await checkRateLimit(getClientIp(request), 'classify-keyword');
  if (!allowed) {
    return NextResponse.json(
      { error: 'Rate limit exceeded' },
      { status: 429, headers: { 'Retry-After': String(resetAt - Math.floor(Date.now() / 1000)) } }
    );
  }

  const supabase = createServiceClient();

  const entities = await loadEntities(supabase);
  if (entities.length === 0) {
    return NextResponse.json({ error: 'No active entities found' }, { status: 500 });
  }

  let totalProcessed = 0;
  let totalMatched = 0;
  let totalNoMatch = 0;
  let totalErrors = 0;

  // Process in batches until no unprocessed articles remain
  let hasMore = true;
  while (hasMore) {
    const articles = await getUnprocessedArticles(supabase);
    if (articles.length === 0) {
      hasMore = false;
      break;
    }

    for (const article of articles) {
      try {
        const mentions = classifyArticle(
          article.title,
          article.summary,
          article.content,
          entities
        );

        await updateArticleClassification(article.id, mentions, supabase);
        totalProcessed++;

        if (mentions.length > 0) {
          totalMatched++;
        } else {
          totalNoMatch++;
        }
      } catch {
        totalErrors++;
      }
    }

    // If we got fewer than 50, there are no more
    if (articles.length < 50) {
      hasMore = false;
    }
  }

  return NextResponse.json({
    timestamp: new Date().toISOString(),
    entities_loaded: entities.length,
    articles_processed: totalProcessed,
    articles_matched: totalMatched,
    articles_no_match: totalNoMatch,
    errors: totalErrors,
  });
}
