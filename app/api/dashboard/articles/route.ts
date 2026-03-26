import { NextResponse } from 'next/server';
import { getAuthenticatedClient } from '@/lib/auth/clerk';
import { createServiceClient } from '@/lib/supabase/server';

function classifySignal(score: number): string {
  if (score > 0.5) return 'BULLISH SENTIMENT';
  if (score > 0) return 'INFORMATION';
  if (score > -0.3) return 'NEUTRAL';
  if (score > -0.6) return 'CAUTIONARY SIGNAL';
  return 'CRITICAL ALERT';
}

export async function GET() {
  const authed = await getAuthenticatedClient();
  if (!authed) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const db = createServiceClient();
  const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();

  const { data: articles } = await db
    .from('articles')
    .select('id, title, content, source_name, published_at, entity_mentions, dominant_themes')
    .eq('classifier_stage', 'llm')
    .gte('created_at', twoDaysAgo)
    .order('created_at', { ascending: false })
    .limit(20);

  const formatted = (articles ?? []).map((a) => {
    const mentions = (a.entity_mentions ?? []) as Array<{ entity_id: string; sentiment_score: number }>;
    const avgSentiment = mentions.length > 0
      ? mentions.reduce((sum, m) => sum + m.sentiment_score, 0) / mentions.length
      : 0;

    return {
      id: a.id,
      title: a.title ?? '',
      source_name: a.source_name ?? 'Unknown',
      published_at: a.published_at,
      sentiment_score: avgSentiment,
      signal_type: classifySignal(avgSentiment),
      body_preview: (a.content ?? '').slice(0, 200),
      tags: (a.dominant_themes ?? []).slice(0, 4),
    };
  });

  return NextResponse.json({ articles: formatted });
}
