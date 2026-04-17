import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';
import { verifyCronSecret } from '@/lib/auth/cron';
import { analyzeSentiment } from '@/lib/ai/sentiment';
import type { Article, EntityMention } from '@/types';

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
  const batchSize = Math.min(parseInt(searchParams.get('batch_size') ?? '100', 10), 100);
  const offset = parseInt(searchParams.get('offset') ?? '0', 10);

  const db = createServiceClient();

  const { data: articles } = await db
    .from('articles')
    .select('id, title, content, entity_mentions, url_hash')
    .eq('classifier_stage', 'keyword')
    .not('entity_mentions', 'is', null)
    .neq('entity_mentions', '[]')
    .order('published_at', { ascending: false })
    .range(offset, offset + batchSize - 1);

  let processed = 0;
  let scored = 0;

  for (const article of (articles ?? []) as Article[]) {
    processed++;
    const result = analyzeSentiment(article.title ?? '', article.content ?? '');

    const mentions: EntityMention[] = (article.entity_mentions ?? []).map((m) => ({
      entity_id: m.entity_id,
      sentiment_score: result.score,
      confidence: Math.max(m.confidence ?? 0, result.confidence),
    }));

    await db
      .from('articles')
      .update({
        entity_mentions: mentions,
        classifier_stage: 'llm',
        classifier_confidence: result.confidence,
        model_used: 'afinn',
        processing_error: null,
        retry_count: 0,
        last_retry_at: null,
      })
      .eq('id', article.id);

    scored++;
  }

  console.log(`[backfill/sentiment] offset=${offset} processed=${processed} scored=${scored}`);

  return NextResponse.json({
    processed,
    scored,
    failed: 0,
    offset_next: offset + batchSize,
  });
}
