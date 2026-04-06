import { NextResponse } from 'next/server';
import { auth } from '@clerk/nextjs/server';
import { createServiceClient } from '@/lib/supabase/server';

const DEFAULT_SUGGESTIONS = [
  'Give me my morning intelligence brief',
  'Which entities have the highest risk score today?',
  'What are the top political stories in the last 48 hours?',
  'What is happening in KwaZulu-Natal politically?',
  'How has coalition politics shifted this week?',
  'Which parties are gaining ground ahead of LGE 2026?',
  'What is the biggest political risk right now?',
  'What narratives are building in SA politics today?',
];

export async function GET() {
  try {
    const { userId } = await auth();
    if (!userId) return NextResponse.json(DEFAULT_SUGGESTIONS);

    const supabase = createServiceClient();

    // Get client record
    const { data: client } = await supabase
      .from('clients')
      .select('id')
      .eq('clerk_user_id', userId)
      .single();

    const clientId = client?.id ||
      'fe8a0c7f-d53e-4403-b616-51ad161defc3';

    // Get watchlist entities
    const { data: watchlist } = await supabase
      .from('client_watchlist')
      .select('entity_id, entities(name)')
      .eq('client_id', clientId)
      .limit(5);

    if (!watchlist || watchlist.length === 0) {
      return NextResponse.json(DEFAULT_SUGGESTIONS);
    }

    // Build entity-specific queries
    const entityQueries = watchlist
      .map((w: any) => {
        const name = w.entities?.name;
        if (!name) return null;
        return `What narrative is building around ${name}?`;
      })
      .filter(Boolean) as string[];

    // Combine: entity queries first, then defaults to fill to 8
    const combined = [
      ...entityQueries,
      ...DEFAULT_SUGGESTIONS,
    ];

    const unique = [...new Set(combined)].slice(0, 8);
    return NextResponse.json(unique);

  } catch (err) {
    console.error('Suggestions error:', err);
    return NextResponse.json(DEFAULT_SUGGESTIONS);
  }
}
