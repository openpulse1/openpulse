import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';
import { verifyCronSecret } from '@/lib/auth/cron';
import { loadEntities } from '@/lib/ai/keyword-classifier';
import { processArticle } from '@/lib/ai/llm-processor';
import type { Article } from '@/types';

export const maxDuration = 300;

export async function POST(request: NextRequest) {
  return handle(request);
}

export async function GET(request: NextRequest) {
  return handle(request);
}

async function handle(request: NextRequest) {
  if (!verifyCronSecret(request.headers.get('authorization'), request.headers.get('x-cron-secret'))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { searchParams } = new URL(request.url);
  const batchSize = Math.min(parseInt(searchParams.get('batch_size') ?? '20', 10), 20);
  const offset = parseInt(searchParams.get('offset') ?? '0', 10);

  const db = createServiceClient();
  const entities = await loadEntities(db);

  // Fetch keyword-tagged articles NOT yet at llm stage, ordered newest first
  const { data: articles } = await db
    .from('articles')
    .select('*')
    .eq('classifier_stage', 'keyword')
    .not('entity_mentions', 'is', null)
    .neq('entity_mentions', '[]')
    .order('published_at', { ascending: false })
    .range(offset, offset + batchSize - 1);

  let processed = 0;
  let scored = 0;
  let failed = 0;
  const errors: Array<{ article_id: string; error: string }> = [];

  for (const article of (articles ?? []) as Article[]) {
    processed++;
    try {
      const result = await processArticle(article, entities, db);
      if (result.success) scored++;
      else { failed++; errors.push({ article_id: article.id, error: result.error ?? 'unknown' }); }
    } catch (err) {
      failed++;
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[backfill/sentiment] FAILED id=${article.id} error=${msg}`);
      errors.push({ article_id: article.id, error: msg });
    }

    // Rate-limit pacing between sentiment API calls
    await new Promise((resolve) => setTimeout(resolve, 500));
  }

  console.log(`[backfill/sentiment] offset=${offset} processed=${processed} scored=${scored} failed=${failed}`);

  return NextResponse.json({
    processed,
    scored,
    failed,
    offset_next: offset + batchSize,
    errors: errors.slice(0, 10),
  });
}
