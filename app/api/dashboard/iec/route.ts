import { NextResponse } from 'next/server';
import { getAuthenticatedClient } from '@/lib/auth/clerk';
import { createServiceClient } from '@/lib/supabase/server';
import { getWeightedSentiment } from '@/lib/ai/sentiment';

interface PartyConfig {
  display_name: string;
  search: string[];
  result_2024: number;
}

const PARTY_CONFIG: PartyConfig[] = [
  { display_name: 'ANC', search: ['ANC', 'African National Congress'], result_2024: 40.2 },
  { display_name: 'DA', search: ['DA', 'Democratic Alliance'], result_2024: 21.8 },
  { display_name: 'MK Party', search: ['MK Party', 'uMkhonto', 'MK'], result_2024: 14.6 },
  { display_name: 'EFF', search: ['EFF', 'Economic Freedom Fighters'], result_2024: 9.5 },
  { display_name: 'IFP', search: ['IFP', 'Inkatha'], result_2024: 3.8 },
  { display_name: 'FF+', search: ['FF+', 'Freedom Front'], result_2024: 2.4 },
  { display_name: 'ActionSA', search: ['ActionSA', 'Action SA'], result_2024: 2.2 },
  { display_name: 'Patriotic Alliance', search: ['Patriotic Alliance', 'PA'], result_2024: 2.1 },
  { display_name: 'Rise Mzansi', search: ['Rise Mzansi'], result_2024: 1.3 },
];

export async function GET() {
  const authed = await getAuthenticatedClient();
  if (!authed) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const db = createServiceClient();

  // Get all political party entities to match against aliases
  const { data: allEntities } = await db
    .from('entities')
    .select('id, name')
    .eq('type', 'political_party');

  const entityList = allEntities ?? [];

  const parties = await Promise.all(
    PARTY_CONFIG.map(async (config) => {
      // Find entity matching any of the search aliases (case-insensitive)
      const entity = entityList.find((e) =>
        config.search.some((alias) => e.name.toLowerCase() === alias.toLowerCase())
      );

      if (!entity) {
        // No entity in DB — show party with null sentiment
        return {
          entity_id: null,
          name: config.display_name,
          result_2024: `${config.result_2024.toFixed(1)}%`,
          sentiment: 0,
          trend: 'stable' as const,
        };
      }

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
        name: config.display_name,
        result_2024: `${config.result_2024.toFixed(1)}%`,
        sentiment: Math.round(sentiment.weighted_score * 100) / 100,
        trend,
      };
    })
  );

  // Already sorted by result_2024 via PARTY_CONFIG order

  // Days to election
  const electionDate = new Date('2026-11-02');
  const today = new Date();
  const days_to_election = Math.floor((electionDate.getTime() - today.getTime()) / (1000 * 60 * 60 * 24));

  return NextResponse.json({ parties, days_to_election });
}
