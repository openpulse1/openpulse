import { NextRequest, NextResponse } from 'next/server';
import { auth } from '@clerk/nextjs/server';
import { verifyCronSecret } from '@/lib/auth/cron';
import { createServiceClient } from '@/lib/supabase/server';

const DEFAULT_SUGGESTIONS = [
  'What is driving the ANC sentiment shift?',
  'Give me my morning intelligence brief',
  'What narratives are building around the DA?',
  'How is the EFF performing in recent coverage?',
  'What is happening in KwaZulu-Natal politically?',
  'Which entities have the highest risk score today?',
  'What are the top political stories in the last 48 hours?',
  'How has MK Party sentiment changed this week?',
];

export async function GET(request: NextRequest) {
  // Dual auth: accept either CRON_SECRET (cron jobs) or Clerk session (dashboard users)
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

    // Get client's watchlist entities
    const { data: watchlistRows } = await db
      .from('client_watchlist')
      .select('entity_id')
      .eq('client_id', clientId);

    const entityIds = (watchlistRows ?? []).map((r) => r.entity_id);

    if (entityIds.length === 0) {
      return NextResponse.json({ suggestions: DEFAULT_SUGGESTIONS.slice(0, 8) });
    }

    // Fetch entity names
    const { data: entities } = await db
      .from('entities')
      .select('id, name')
      .in('id', entityIds);

    const entityNames = (entities ?? []).map((e) => e.name);

    // Generate entity-specific queries
    const entityQueries = entityNames.slice(0, 5).map((name) =>
      `What narrative is building around ${name}?`
    );

    const suggestions = [...entityQueries, ...DEFAULT_SUGGESTIONS].slice(0, 8);

    return NextResponse.json({ suggestions });
  } catch {
    return NextResponse.json({ suggestions: DEFAULT_SUGGESTIONS.slice(0, 8) });
  }
}
