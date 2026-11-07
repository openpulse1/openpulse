import { NextRequest, NextResponse } from 'next/server';
import { verifyCronSecret } from '@/lib/auth/cron';
import { createServiceClient } from '@/lib/supabase/server';
import { boundedFetch } from '@/lib/cron/bounded-fetch';
import { CORPUS_SOURCES, scanCorpusBatch, type CorpusSource } from '@/lib/entities/corpus-discovery';

function scanFailureDiagnostic(failure: unknown) {
  const phases = new Map([
    ['DISCOVERY_SCAN_DEADLINE', 'deadline'],
    ['DISCOVERY_PROGRESS_UNAVAILABLE', 'progress_read'],
    ['DISCOVERY_SOURCE_UNAVAILABLE', 'source_read'],
    ['DISCOVERY_PROGRESS_CONFLICT', 'progress_advance'],
    ['DISCOVERY_STAGING_FAILED', 'observation_write'],
    ['DISCOVERY_STAGING_COUNT_MISMATCH', 'observation_receipt'],
    ['EVIDENCE_STORAGE_FAILED', 'connection_write'],
    ['EVIDENCE_STORAGE_COUNT_MISMATCH', 'connection_receipt'],
    ['CONNECTION_REGISTER_UNAVAILABLE', 'connector_register'],
    ['CONNECTION_ARCHIVE_UNAVAILABLE', 'connector_archive'],
    ['CONNECTION_REGISTER_CHANGED', 'connector_validation'],
    ['CONNECTION_BINDINGS_UNAVAILABLE', 'connector_bindings'],
    ['CONNECTION_BINDING_CONFLICT', 'connector_validation'],
    ['CONNECTION_SURFACE_LIMIT', 'connector_validation'],
    ['DISCOVERY_INPUT_TOO_LARGE', 'source_validation'],
    ['OBSERVATION_EVIDENCE_MISMATCH', 'observation_validation'],
    ['INVALID_PAGE_RANGE', 'observation_validation'],
    ['INVALID_SOURCE_URL', 'observation_validation'],
    ['EMPTY_IDENTITY_FORM', 'observation_validation'],
  ]);
  try {
    const message: unknown = failure instanceof Error ? failure.message : null;
    const code = typeof message === 'string' && phases.has(message)
      ? message : 'UNCLASSIFIED_SCAN_FAILURE';
    const allowedNames = new Set(['Error', 'AbortError', 'TimeoutError', 'ZodError']);
    const name: unknown = failure instanceof Error ? failure.name : null;
    const errorName = typeof name === 'string' && allowedNames.has(name)
      ? name : 'OtherError';
    const cause: unknown = failure instanceof Error ? failure.cause : null;
    const causeCode: unknown = cause !== null && typeof cause === 'object' && 'code' in cause
      ? cause.code : null;
    const sqlState = typeof causeCode === 'string' && /^[0-9A-Z]{5}$/u.test(causeCode)
      ? causeCode : null;
    return { diagnosticStatus: 'available', code, errorName,
      phase: phases.get(code) ?? 'unclassified', sqlState };
  } catch {
    return { diagnosticStatus: 'metadata_unavailable', code: 'UNCLASSIFIED_SCAN_FAILURE',
      errorName: 'OtherError', phase: 'unclassified', sqlState: null };
  }
}

export const maxDuration = 60;
export async function POST(request: NextRequest) {
  if (!verifyCronSecret(request.headers.get('authorization'), request.headers.get('x-cron-secret'))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  if (process.env.ENTITY_DISCOVERY_ENABLED !== 'true') return NextResponse.json({ status: 'disabled', health: 'config_error' });
  const source = new URL(request.url).searchParams.get('source');
  if (!CORPUS_SOURCES.includes(source as CorpusSource)) return NextResponse.json({ error: 'INVALID_SOURCE' }, { status: 400 });
  // Finish before the next source's twenty-second slot to protect interactive reads.
  const scanStartedMillis = Date.now();
  const deadline = scanStartedMillis + 15_000;
  try {
    const result = await scanCorpusBatch(createServiceClient(boundedFetch(deadline)), source as CorpusSource, deadline);
    return NextResponse.json({ status: 'scanned', health: result.records ? 'healthy' : 'healthy_no_items',
      processed: result.records, collected: result.observations, ...result });
  } catch (failure: unknown) {
    const failedMillis = Date.now();
    console.error('[entity-discovery] corpus scan failed; checkpoint retained', JSON.stringify({
      kind: 'corpus_scan_failure', source,
      startedAtUtc: new Date(scanStartedMillis).toISOString(),
      failedAtUtc: new Date(failedMillis).toISOString(),
      elapsedMs: failedMillis - scanStartedMillis, remainingBudgetMs: deadline - failedMillis,
      ...scanFailureDiagnostic(failure),
    }));
    return NextResponse.json({ error: 'DISCOVERY_SCAN_FAILED' }, { status: 503 });
  }
}
