import { NextResponse } from 'next/server';
import { getAuthenticatedClient } from '@/lib/auth/clerk';
import { createServiceClient } from '@/lib/supabase/server';
import { getWeightedSentiment } from '@/lib/ai/sentiment';

const PARTY_NAMES = ['ANC', 'DA', 'EFF', 'MK Party', 'IFP', 'FF+', 'Patriotic Alliance'];

const ELECTION_2024: Record<string, string> = {
  'ANC': '40.18%',
  'DA': '21.81%',
  'EFF': '9.52%',
  'MK Party': '14.58%',
  'IFP': '3.85%',
  'FF+': '1.36%',
  'Patriotic Alliance': '2.06%',
};

export async function GET() {
  const authed = await getAuthenticatedClient();
  if (!authed) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const db = createServiceClient();

  const { data: entities } = await db
    .from('entities')
    .select('id, name')
    .in('name', PARTY_NAMES);

  const parties = await Promise.all(
    (entities ?? []).map(async (entity) => {
      const sentiment = await getWeightedSentiment(entity.id, 7);
      const prevSentiment = await getWeightedSentiment(entity.id, 14);

      let trend: 'rising' | 'falling' | 'stable' = 'stable';
      if (sentiment.sample_count > 0 && prevSentiment.sample_count > 0) {
        const delta = sentiment.weighted_score - prevSentiment.weighted_score;
        if (delta > 0.1) trend = 'rising';
        else if (delta < -0.1) trend = 'falling';
      }

      return {
        entity_id: entity.id,
        name: entity.name,
        result_2024: ELECTION_2024[entity.name] ?? '—',
        sentiment: Math.round(sentiment.weighted_score * 100) / 100,
        trend,
      };
    })
  );

  return NextResponse.json({ parties });
}
