import { NextResponse } from 'next/server';
import { getAuthenticatedClient } from '@/lib/auth/clerk';
import { buildAgentContext } from '@/lib/ai/agent-context';

export async function GET() {
  const authed = await getAuthenticatedClient();
  if (!authed) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const context = await buildAgentContext(authed.clientId);
    return NextResponse.json({
      watchlist: context.watchlist,
      pipeline_stats: context.pipeline_stats,
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Failed to load watchlist' },
      { status: 500 }
    );
  }
}
