import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';
import { verifyCronSecret } from '@/lib/auth/cron';
import { tagProvinces } from '@/lib/geo/tagger';
import { publicErrorResponse } from '@/lib/http/public-error';

export const maxDuration = 300;

const BATCH_SIZE = 100;

type ArticleTextRow = {
  id: string;
  title: string | null;
  content: string | null;
};

export async function POST(request: NextRequest) {
  if (!verifyCronSecret(request.headers.get('authorization'), request.headers.get('x-cron-secret'))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const db = createServiceClient();

  // Untagged sentinel = the '{}' default. Process one batch per call; the caller
  // re-invokes to work through the corpus.
  const { data: articles, error } = await db
    .from('articles')
    .select('id, title, content')
    .eq('province_tags', '{}')
    .limit(BATCH_SIZE);

  if (error) {
    return publicErrorResponse({
      scope: 'admin/backfill-geo-tags',
      code: 'ARTICLE_LOOKUP_FAILED',
      cause: error,
    });
  }

  const rows = (articles ?? []) as ArticleTextRow[];
  let processed = 0;
  let tagged = 0;

  for (const article of rows) {
    processed++;
    const provinceTags = tagProvinces(`${article.title ?? ''} ${article.content ?? ''}`);
    if (provinceTags.length === 0) continue;

    const { error: updateError } = await db
      .from('articles')
      .update({ province_tags: provinceTags })
      .eq('id', article.id);

    if (!updateError) tagged++;
  }

  const { count: remaining } = await db
    .from('articles')
    .select('id', { count: 'exact', head: true })
    .eq('province_tags', '{}');

  return NextResponse.json({ processed, tagged, remaining: remaining ?? 0 });
}
