import { NextResponse } from 'next/server';
import { getAuthenticatedClient } from '@/lib/auth/clerk';
import { buildAgentContext } from '@/lib/ai/agent-context';

export async function GET() {
  const authed = await getAuthenticatedClient();
  if (!authed) {
    return NextResponse.json({
      suggestions: [
        'Give me my morning intelligence brief',
        'Which entity is most at risk?',
        'What narrative shifts happened this week?',
        'Compare ANC and DA sentiment trends',
      ],
    });
  }

  try {
    const context = await buildAgentContext(authed.clientId);
    const suggestions: string[] = [];

    const falling = context.watchlist.find((e) => e.trend === 'falling');
    if (falling) suggestions.push(`What is driving the ${falling.entity_name} decline?`);

    const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const recentAlert = context.recent_alerts.find((a) => a.triggered_at > oneDayAgo);
    if (recentAlert) suggestions.push(`Explain the ${recentAlert.entity_name} alert that fired today`);

    const narrativeEntity = context.watchlist.find((e) => e.active_narratives.length > 0);
    if (narrativeEntity) suggestions.push(`What narrative is building around ${narrativeEntity.entity_name}?`);

    suggestions.push('Give me my morning intelligence brief');

    return NextResponse.json({ suggestions: suggestions.slice(0, 5) });
  } catch {
    return NextResponse.json({
      suggestions: ['Give me my morning intelligence brief'],
    });
  }
}
