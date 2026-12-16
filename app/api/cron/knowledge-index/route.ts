import { randomUUID } from 'node:crypto';
import { ManagedIdentityCredential } from '@azure/identity';
import { NextRequest, NextResponse } from 'next/server';
import { verifyCronSecret } from '@/lib/auth/cron';
import { createServiceClient } from '@/lib/supabase/server';
import { boundedFetch } from '@/lib/cron/bounded-fetch';
import { indexStore } from '@/lib/knowledge/index-store';
import { INDEX, UUID, searchWriter } from '@/lib/knowledge/index-search';
import { runIndex } from '@/lib/knowledge/index-sync';

export const maxDuration = 240;

export async function POST(request: NextRequest) {
  try {
    if (!verifyCronSecret(request.headers.get('authorization'), request.headers.get('x-cron-secret'))) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
  } catch {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const params = request.nextUrl.searchParams;
  const mode = params.get('mode');
  const index = params.get('index') ?? (mode === 'rebuild' ? '' : process.env.KNOWLEDGE_INDEX_NAME ?? 'kc-v1');
  const after = params.get('after');
  if ((mode !== 'sync' && mode !== 'reconcile' && mode !== 'rebuild') ||
      !INDEX.test(index) || (after !== null && (mode !== 'rebuild' || !UUID.test(after)))) {
    return NextResponse.json({ error: 'Invalid index request' }, { status: 400 });
  }
  try {
    const deadline = Date.now() + 200_000;
    const send = boundedFetch(deadline);
    const db = indexStore(createServiceClient(send), index, randomUUID());
    const state = await db.claim();
    if (!state) return NextResponse.json({ skipped: true, reason: 'lease_held' });
    try {
      const credential = new ManagedIdentityCredential();
      const token = await credential.getToken('https://search.azure.com/.default', {
        abortSignal: AbortSignal.timeout(10_000),
      });
      const search = searchWriter(index, token.token, send);
      const result = await runIndex(db, search, state, mode, deadline, after);
      // Manual rebuilds have no timer invocation. Log only aggregate counts.
      const { lag_seconds, diff_count, batches, upserts, deletes, health } = result;
      console.log(JSON.stringify({ event: 'scheduler_run', route: '/api/cron/knowledge-index',
        mode, index, health, lag_seconds, diff_count, batches, upserts, deletes }));
      return NextResponse.json(result);
    } finally {
      await db.checkpoint(null, null, true);
    }
  } catch (error) {
    // Error codes only (INDEX_PARTIAL, JOB_DEADLINE, ...); never request data.
    const reason = error instanceof Error ? error.message.slice(0, 80) : 'unknown';
    console.error(JSON.stringify({ event: 'knowledge_index_failed', mode, index, reason }));
    return NextResponse.json({ error: 'INDEX_RUN_FAILED' }, { status: 503 });
  }
}
