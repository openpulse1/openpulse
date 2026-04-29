import { NextRequest, NextResponse } from 'next/server';
import { getCurrentClientOrThrow, handleAuthError, type CurrentClient } from '@/lib/auth/get-client';
import { createServiceClient } from '@/lib/supabase/server';

const GENERIC_SUGGESTIONS = [
  'Give me my morning intelligence brief',
  'Which entities have the highest risk score today?',
  'What are the top political stories in the latest OpenPulse feed?',
  'What narrative shifts occurred in the last 7 days?',
  'Which alerts fired in the last 24 hours?',
  'What should I watch in KwaZulu-Natal politics over the next 24 hours?',
  'How has coalition politics shifted this week?',
  'Which parties are gaining ground ahead of LGE 2026?',
  'Which entities are showing unusual media momentum today?',
  'What are the strongest narratives in the current OpenPulse feed?',
  'Which provinces show the most political volatility right now?',
  'What is the biggest watchpoint for the next 24 hours?',
];

function entityFocusedQueries(name: string): string[] {
  return [
    `What is the current OpenPulse read on ${name}?`,
    `Which recent articles are driving risk around ${name}?`,
    `What narrative shifts mention ${name} in the last 7 days?`,
    `Which alerts involving ${name} fired in the last 24 hours?`,
    `How is ${name} positioned ahead of LGE 2026?`,
    `What should I watch around ${name} over the next 24 hours?`,
    `Which sources are shaping coverage of ${name}?`,
    `What are the latest developments involving ${name}?`,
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
