import { NextRequest, NextResponse } from 'next/server';
import { auth } from '@clerk/nextjs/server';
import { verifyCronSecret } from '@/lib/auth/cron';
import { createServiceClient } from '@/lib/supabase/server';

const DEFAULT_SUGGESTIONS = [
  'Give me my morning intelligence brief',
  'Which entities have the highest risk score today?',
  'What are the top political stories in the last 48 hours?',
  'What is happening in KwaZulu-Natal politically?',
  'How has coalition politics shifted this week?',
  'What narratives are building in SA politics today?',
  'Which parties are gaining ground ahead of LGE 2026?',
  'What is the biggest political risk right now?',
];

export async function GET(request: NextRequest) {
  let isAuthorized = false;
  if (verifyCronSecret(request.headers.get('authorization'), request.headers.get('x-cron-secret'))) {
    isAuthorized = true;
  }
  if (!isAuthorized) {
    const { userId } = await auth();
    if (userId) isAuthorized = true;
  }
  if (!isAuthorized) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const clientId = request.nextUrl.searchParams.get('client_id');
  if (!clientId) {
    return NextResponse.json({ suggestions: DEFAULT_SUGGESTIONS.slice(0, 8) });
  }

  try {
    const db = createServiceClient();

    const { data: watchlistRows } = await db
      .from('client_watchlist')
      .select('entity_id')
      .eq('client_id', clientId);

    const entityIds = (watchlistRows ?? []).map((r) => r.entity_id);

    if (entityIds.length === 0) {
      return NextResponse.json({ suggestions: DEFAULT_SUGGESTIONS.slice(0, 8) });
    }

    const { data: entities } = await db
      .from('entities')
      .select('id, name')
      .in('id', entityIds);

    const entityQueries = (entities ?? []).slice(0, 5).map((e) =>
      `What narrative is building around ${e.name}?`
    );

    const suggestions = [...entityQueries, ...DEFAULT_SUGGESTIONS].slice(0, 8);

    return NextResponse.json({ suggestions });
  } catch {
    return NextResponse.json({ suggestions: DEFAULT_SUGGESTIONS.slice(0, 8) });
  }
}
