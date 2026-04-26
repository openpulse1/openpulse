import { NextRequest, NextResponse } from 'next/server';
import { getCurrentClientOrThrow, handleAuthError, type CurrentClient } from '@/lib/auth/get-client';
import { createServiceClient } from '@/lib/supabase/server';

const GENERIC_SUGGESTIONS = [
  'Give me my morning intelligence brief',
  'Which entities have the highest risk score today?',
  'What are the top political stories in the last 48 hours?',
  'What narrative shifts have occurred this week?',
  'What should I be watching in the next 24 hours?',
  'What is happening in KwaZulu-Natal politically?',
  'How has coalition politics shifted this week?',
  'Which parties are gaining ground ahead of LGE 2026?',
  'What is the biggest political risk right now?',
  'What narratives are building in SA politics today?',
  'What are the top corruption stories this week?',
  'Which provinces show the most political volatility?',
];

function entityFocusedQueries(name: string): string[] {
  return [
    `What narrative is building around ${name}?`,
    `What is ${name}'s current risk profile?`,
    `What are the top stories involving ${name} today?`,
    `How is ${name} positioned ahead of LGE 2026?`,
    `What are the latest developments on ${name}?`,
    `How has sentiment toward ${name} shifted in the last week?`,
    `What internal tensions are affecting ${name}?`,
    `Who are ${name}'s main allies and rivals right now?`,
  ];
}

function dedupePad(list: string[], target: number): string[] {
  return [...new Set(list)].slice(0, target);
}

function fallback(): string[] {
  return dedupePad(GENERIC_SUGGESTIONS, 20);
}

export async function GET(request: NextRequest) {
  let client: CurrentClient;
  try {
    client = await getCurrentClientOrThrow();
  } catch (err) {
    return handleAuthError(err);
  }

  try {
    const { searchParams } = new URL(request.url);
    const entityId = searchParams.get('entityId');

    const supabase = createServiceClient();

    // Entity-focused mode — 8 entity queries + 12 generic
    if (entityId) {
      const { data: entity } = await supabase
        .from('entities')
        .select('name')
        .eq('id', entityId)
        .single();

      if (entity?.name) {
        const combined = [
          ...entityFocusedQueries(entity.name),
          ...GENERIC_SUGGESTIONS,
        ];
        return NextResponse.json(dedupePad(combined, 20));
      }
    }

    // Default mode — per-watchlist-entity narrative queries + generic
    const { data: watchlist } = await supabase
      .from('client_watchlist')
      .select('entity_id, entities(name)')
      .eq('client_id', client.id)
      .limit(10);

    const entityQueries = (watchlist ?? [])
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .map((w: any) => {
        const name = w.entities?.name;
        return name ? `What narrative is building around ${name}?` : null;
      })
      .filter((s): s is string => Boolean(s));

    const combined = [...entityQueries, ...GENERIC_SUGGESTIONS];
    return NextResponse.json(dedupePad(combined, 20));
  } catch (err) {
    console.error('Suggestions error:', err);
    return NextResponse.json(fallback());
  }
}
