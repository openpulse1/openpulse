import { withCronExecution, CRON_JOB_KEYS } from '@/lib/cron/execution';
import { NextRequest, NextResponse } from 'next/server';
import { generateClientBrief } from '@/lib/ai/pdf-brief';
import { scheduledWork } from '@/lib/cron/scheduled-work';
import { verifyCronSecret } from '@/lib/auth/cron';
import { localBriefStorageError } from '@/lib/storage/brief';
import { publicErrorResponse } from '@/lib/http/public-error';

// Weekly Azure timer: Sunday at 23:00 SAST (21:00 UTC).

export const maxDuration = 300;

export async function GET(request: NextRequest) {
  if (!verifyCronSecret(request.headers.get('authorization'), request.headers.get('x-cron-secret'))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const storageError = localBriefStorageError();
  if (storageError) return NextResponse.json({ error: storageError }, { status: 503 });

  return scheduledWork(CRON_JOB_KEYS.briefs, 604800, async (supabase, deadline) => {
  const weekEnding = new Date();

  // Load all active clients
  const { data: clients, error } = await supabase
    .from('clients')
    .select('id, name')
    .eq('is_active', true);

  if (error) {
    return publicErrorResponse({
      scope: 'briefs/generate-all',
      code: 'CLIENT_LOOKUP_FAILED',
      cause: error,
    });
  }

  let generated = 0;
  let failed = 0;
  let skippedNoWatchlist = 0;
  const clientIds = (clients ?? []).map(client => client.id);
  const { data: watchlist, error: watchlistError } = clientIds.length
    ? await supabase.from('client_watchlist').select('client_id').in('client_id', clientIds)
    : { data: [], error: null };
  if (watchlistError) {
    return publicErrorResponse({ scope: 'briefs/generate-all', code: 'WATCHLIST_LOOKUP_FAILED', cause: watchlistError });
  }
  const eligible = new Set((watchlist ?? []).map(row => row.client_id));
  const results: Array<{ client_id: string; client_name: string; success: boolean; error?: string }> = [];

  for (const client of clients ?? []) {
    if (Date.now() >= deadline) break;
    if (!eligible.has(client.id)) {
      skippedNoWatchlist++;
      continue;
    }
    try {
      const entry = await withCronExecution(supabase, `brief:${client.id}`, {
        windowSeconds: 604800, leaseTtl: '4 minutes', callerTag: 'weekly-brief',
      }, () => generateClientBrief(client.id, weekEnding, supabase, deadline));
      if ((!entry.ran && entry.skip.reason !== 'already_succeeded') || (entry.ran && !entry.completion.confirmed)) {
        throw new Error('BRIEF_COMPLETION_UNCONFIRMED');
      }
      generated++;
      results.push({ client_id: client.id, client_name: client.name, success: true });
    } catch {
      failed++;
      results.push({
        client_id: client.id,
        client_name: client.name,
        success: false,
        error: 'BRIEF_GENERATION_FAILED',
      });
    }
  }

  const complete = failed === 0 && results.length + skippedNoWatchlist === (clients?.length ?? 0);
  return NextResponse.json({ health: complete ? 'healthy' : 'degraded', generated, failed,
    skipped_no_watchlist: skippedNoWatchlist, results }, { status: complete ? 200 : 503 });
  });
}

export const POST = GET;
