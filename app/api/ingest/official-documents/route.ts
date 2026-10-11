import { NextRequest, NextResponse } from 'next/server';
import { verifyCronSecret } from '@/lib/auth/cron';
import { scheduledWork } from '@/lib/cron/scheduled-work';
import { CRON_JOB_KEYS } from '@/lib/cron/execution';
import { collectOfficialSource, OFFICIAL_SOURCES } from '@/lib/official-documents/collect';

export const maxDuration = 300;

export async function GET(request: NextRequest) {
  if (!verifyCronSecret(request.headers.get('authorization'), request.headers.get('x-cron-secret'))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  return scheduledWork(CRON_JOB_KEYS.officialDocuments, 21600, async (db, deadline) => {
    const outcomes = await Promise.allSettled(OFFICIAL_SOURCES.map(source => collectOfficialSource(db, source, deadline)));
    const details = outcomes.flatMap(result => result.status === 'fulfilled' ? [result.value] : []);
    const failedSources = outcomes.filter(result => result.status === 'rejected').length;
    const errors = outcomes.flatMap((result, index) => {
      if (result.status !== 'rejected') return [];
      const code = result.reason instanceof Error && /^[A-Z][A-Z0-9_]{2,63}$/.test(result.reason.message)
        ? result.reason.message : 'SOURCE_COLLECTION_FAILED';
      return [{ source: OFFICIAL_SOURCES[index], error: code }];
    });
    const failedDocuments = details.reduce((sum, result) => sum + result.failed, 0);
    return NextResponse.json({ health: failedSources || failedDocuments ? 'degraded' : 'healthy',
      sources_succeeded: details.length, sources_failed: failedSources, documents_failed: failedDocuments,
      versions_saved: details.reduce((sum, result) => sum + result.versions_saved, 0),
      pending_review: true, details, errors,
    }, { status: failedSources ? 503 : 200 });
  });
}

export const POST = GET;
