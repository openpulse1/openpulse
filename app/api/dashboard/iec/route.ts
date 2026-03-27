import { NextResponse } from 'next/server';
import { getAuthenticatedClient } from '@/lib/auth/clerk';
import { createServiceClient } from '@/lib/supabase/server';
import { getWeightedSentiment } from '@/lib/ai/sentiment';

const PARTY_NAMES = [
  'ANC', 'DA', 'EFF', 'MK Party', 'IFP', 'FF+',
  'Patriotic Alliance', 'ActionSA', 'Rise Mzansi',
];

const ELECTION_2024: Record<string, number> = {
  'ANC': 40.2,
  'DA': 21.8,
  'EFF': 9.5,
  'MK Party': 14.6,
  'IFP': 3.8,
  'FF+': 2.4,
  'Patriotic Alliance': 2.1,
  'ActionSA': 2.2,
  'Rise Mzansi': 1.3,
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
        result_2024: `${(ELECTION_2024[entity.name] ?? 0).toFixed(1)}%`,
        sentiment: Math.round(sentiment.weighted_score * 100) / 100,
        trend,
      };
    })
  );

  // Sort by 2024 result descending
  parties.sort((a, b) => (ELECTION_2024[b.name] ?? 0) - (ELECTION_2024[a.name] ?? 0));

  // Days to election
  const electionDate = new Date('2026-11-02');
  const today = new Date();
  const days_to_election = Math.floor((electionDate.getTime() - today.getTime()) / (1000 * 60 * 60 * 24));

  return NextResponse.json({ parties, days_to_election });
}
