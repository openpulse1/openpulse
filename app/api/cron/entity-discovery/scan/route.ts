import { NextRequest, NextResponse } from 'next/server';
import { verifyCronSecret } from '@/lib/auth/cron';
import { createServiceClient } from '@/lib/supabase/server';
import { boundedFetch } from '@/lib/cron/bounded-fetch';
import { CORPUS_SOURCES, scanCorpusBatch, type CorpusSource } from '@/lib/entities/corpus-discovery';

export const maxDuration = 60;
export async function POST(request: NextRequest) {
  if (!verifyCronSecret(request.headers.get('authorization'), request.headers.get('x-cron-secret'))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  if (process.env.ENTITY_DISCOVERY_ENABLED !== 'true') return NextResponse.json({ status: 'disabled', health: 'config_error' });
  const source = new URL(request.url).searchParams.get('source');
  if (!CORPUS_SOURCES.includes(source as CorpusSource)) return NextResponse.json({ error: 'INVALID_SOURCE' }, { status: 400 });
  // Finish before the next source's twenty-second slot to protect interactive reads.
  const deadline = Date.now() + 15_000;
  try {
    const result = await scanCorpusBatch(createServiceClient(boundedFetch(deadline)), source as CorpusSource, deadline);
    return NextResponse.json({ status: 'scanned', health: result.records ? 'healthy' : 'healthy_no_items',
      processed: result.records, collected: result.observations, ...result });
  } catch {
    console.error('[entity-discovery] corpus scan failed; checkpoint retained');
    return NextResponse.json({ error: 'DISCOVERY_SCAN_FAILED' }, { status: 503 });
  }
}
