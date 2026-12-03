import { sourceFailureCount } from '@/lib/cron/source-health';
import { failedSources as safeSources } from '@/azure/scheduler/src/lib/failed-sources';
import { NextRequest, NextResponse } from 'next/server';
import { verifyCronSecret } from '@/lib/auth/cron';
import { scheduledWork } from '@/lib/cron/scheduled-work';
import { localStorageConfig } from '@/lib/storage/backend';
import { openLocalOfficialArchive } from '@/lib/storage/local-official';
import { CRON_JOB_KEYS } from '@/lib/cron/execution';
import { collectOfficialSource, OFFICIAL_SOURCES } from '@/lib/official-documents/collect';
import { ocrDeps, sweepOfficialOcr, type OcrSweepResult } from '@/lib/official-documents/ocr';

export const maxDuration = 300;

export async function GET(request: NextRequest) {
  if (!verifyCronSecret(request.headers.get('authorization'), request.headers.get('x-cron-secret'))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  let databaseFetch: typeof fetch | undefined;
  try {
    const local = localStorageConfig();
    if (local) {
      await openLocalOfficialArchive(local.root);
      databaseFetch = local.databaseFetch();
    }
  } catch (error) {
    const code = error instanceof Error && /^LOCAL_(STORAGE|ARCHIVE)_[A-Z_]+$/u.test(error.message)
      ? error.message : 'LOCAL_STORAGE_UNAVAILABLE';
    return NextResponse.json({ error: code }, { status: 503 });
  }
  return scheduledWork(CRON_JOB_KEYS.officialDocuments, 21600, async (db, deadline, ledger) => {
    const outcomes = await Promise.allSettled(OFFICIAL_SOURCES.map(source => collectOfficialSource(db, source, deadline)));
    const details = outcomes.flatMap(result => result.status === 'fulfilled' ? [result.value] : []);
    const failedSources = outcomes.filter(result => result.status === 'rejected').length;
    const errors = outcomes.flatMap((result, index) => {
      if (result.status !== 'rejected') return [];
      const code = result.reason instanceof Error && /^[A-Z][A-Z0-9_]{2,63}$/.test(result.reason.message)
        ? result.reason.message : 'SOURCE_COLLECTION_FAILED';
      return [{ source: OFFICIAL_SOURCES[index], error: code }];
    });
    // Scanned PDFs: queue OCR and ingest finished text. Never changes collection health.
    let ocr: OcrSweepResult | { error: string } | null = null;
    if (!databaseFetch && process.env.OFFICIAL_OCR_ENABLED === 'true' && deadline - Date.now() > 20_000) {
      try { ocr = await sweepOfficialOcr(ocrDeps(db), deadline); }
      catch (error) { ocr = { error: error instanceof Error && /^OCR_[A-Z_]+$/.test(error.message) ? error.message : 'OCR_STEP_FAILED' }; }
    }
    const failedDocuments = details.reduce((sum, result) => sum + result.failed, 0);
    const counts = await Promise.allSettled(outcomes.map((o,i) => sourceFailureCount(ledger, OFFICIAL_SOURCES[i], o.status === 'rejected' || o.value.failed > 0)));
    const ages = details.flatMap(d => d.oldest_due_age_hours == null ? [] : [d.oldest_due_age_hours]);
    const oldestDueAgeHours = ages.length ? Math.max(...ages) : null;
    const hardFailure = failedSources > 0 || counts.some(c => c.status === 'rejected' || c.value >= 3)
      || (oldestDueAgeHours !== null && oldestDueAgeHours > 24);
    const warning = failedDocuments > 0 || oldestDueAgeHours !== null;
    return NextResponse.json({ documents_parked: details.reduce((sum,d) => sum + d.parked, 0), health: hardFailure ? 'degraded' : warning ? 'warning' : 'healthy',
      oldest_due_age_hours: oldestDueAgeHours, ocr, sources_succeeded: details.length, sources_failed: failedSources, documents_failed: failedDocuments,
      versions_saved: details.reduce((sum, result) => sum + result.versions_saved, 0),
      pending_review: true, details: details.map(({codes, ...counts}) => ({...counts, failedSources: safeSources(codes.map(code => ({source: counts.source, code})))})), failedSources: safeSources([
        ...counts.flatMap((c,i) => c.status === 'rejected' ? [{source: OFFICIAL_SOURCES[i], code: 'SOURCE_HEALTH_WRITE_FAILED'}] : []),
        ...errors.map(e => ({source: e.source, code: safeSources([{source: e.source, code: e.error}])[0]?.code ?? 'SOURCE_COLLECTION_FAILED'})),
        ...details.flatMap(d => (d.codes ?? []).map(code => ({source: d.source, code}))),
      ]),
    }, { status: failedSources ? 503 : 200 });
  }, databaseFetch);
}

export const POST = GET;
