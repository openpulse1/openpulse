import { NextRequest, NextResponse } from 'next/server';
import { auth } from '@clerk/nextjs/server';
import { verifyCronSecret } from '@/lib/auth/cron';
import { buildAgentContext } from '@/lib/ai/agent-context';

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
    return NextResponse.json({ error: 'client_id required' }, { status: 400 });
  }

  let context;
  try {
    context = await buildAgentContext(clientId);
  } catch {
    return NextResponse.json({ error: 'Client not found' }, { status: 404 });
  }

  const suggestions: string[] = [];

  // 1. Falling entity trend
  const falling = context.watchlist.find((e) => e.trend === 'falling');
  if (falling) {
    suggestions.push(`What is driving the ${falling.entity_name} decline?`);
  }

  // 2. Alert fired in last 24h
  const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const recentAlert = context.recent_alerts.find((a) => a.triggered_at > oneDayAgo);
  if (recentAlert) {
    suggestions.push(`Explain the ${recentAlert.entity_name} alert that fired today`);
  }

  // 3. Active narrative shift
  const narrativeEntity = context.watchlist.find((e) => e.active_narratives.length > 0);
  if (narrativeEntity) {
    suggestions.push(`What narrative is building around ${narrativeEntity.entity_name}?`);
  }

  // 4. Entity with very negative score
  const atRisk = context.watchlist.find((e) => e.weighted_score < -1.5);
  if (atRisk) {
    suggestions.push('Which of my entities is most at risk?');
  }

  // 5. Always include morning brief
  suggestions.push('Give me my morning intelligence brief');

  return NextResponse.json({ suggestions: suggestions.slice(0, 5) });
}
