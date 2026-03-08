import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';
import { loadEntities } from '@/lib/ai/keyword-classifier';
import { getKeywordClassifiedArticles, processArticle } from '@/lib/ai/llm-processor';
import { checkRateLimit, getClientIp } from '@/lib/redis/rate-limit';

export async function GET(request: NextRequest) {
  const cronSecret = request.headers.get('x-cron-secret');
  if (cronSecret !== process.env.CRON_SECRET) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { allowed, remaining, resetAt } = await checkRateLimit(getClientIp(request), 'sentiment-process');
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

  const articles = await getKeywordClassifiedArticles(supabase);

  let processed = 0;
  let succeeded = 0;
  let failed = 0;
  const errors: Array<{ article_id: string; error: string }> = [];

  for (const article of articles) {
    const result = await processArticle(article, entities, supabase);
    processed++;

    if (result.success) {
      succeeded++;
    } else {
      failed++;
      errors.push({ article_id: article.id, error: result.error ?? 'Unknown' });
    }
  }

  return NextResponse.json({
    timestamp: new Date().toISOString(),
    articles_found: articles.length,
    articles_processed: processed,
    articles_succeeded: succeeded,
    articles_failed: failed,
    errors,
  });
}
