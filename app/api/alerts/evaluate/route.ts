import { evaluateAlerts } from '@/lib/ai/alerts';
import { entityJobRoute } from '@/lib/cron/entity-route';
import { NextRequest, NextResponse } from 'next/server';
import { verifyCronSecret } from '@/lib/auth/cron';

export const maxDuration = 300;
const run = entityJobRoute({
  job: 'alerts',
  prepare: async (db, ledger, window, deadline) => ({ work: async (id) => {
    const results = await evaluateAlerts(id, db, { ledger, window, deadline });
    return results.filter((result) => result.triggered).length;
  } }),
});
export async function GET(request: NextRequest) {
  if (!verifyCronSecret(request.headers.get('authorization'), request.headers.get('x-cron-secret'))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  return run(request);
}
export const POST = GET;
