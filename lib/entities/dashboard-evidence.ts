import type { AppointmentCitation } from './appointment-repository';
import type { ConnectionRepository, EntityEvidenceCitation, EntityEvidencePage } from './connections';
import { entityDiscoveryEnabled } from './runtime';

export const DASHBOARD_EVIDENCE_LIMITS = {
  detail: 5, watchlist: 2, maxWatchlistEntities: 10, concurrency: 3,
  detailTimeoutMs: 1000, watchlistEntityTimeoutMs: 300,
} as const;

export type DashboardEvidenceCitation = Pick<EntityEvidenceCitation,
  'connectionId' | 'identityKey' | 'sourceId' | 'name' | 'sourceUrl' | 'sourceClass' | 'publishedAt' | 'pageStart' | 'pageEnd' | 'tenurePeriod'> & {
    passage: string;
    span: EntityEvidenceCitation['mentionSpan'];
  };
export interface DashboardEntityEvidence {
  appointments?: AppointmentCitation[];
  citations: DashboardEvidenceCitation[];
  nextCursor: string | null;
}
export interface DashboardWatchlistEvidencePreview {
  appointments?: AppointmentCitation[];
  /** Number delivered in this preview, never total evidence coverage. */
  previewCount: number;
  latest: DashboardEvidenceCitation[];
  nextCursor: string | null;
}

function toDashboardCitation(citation: EntityEvidenceCitation): DashboardEvidenceCitation {
  return { connectionId: citation.connectionId, identityKey: citation.identityKey, sourceId: citation.sourceId,
    passage: citation.contextText, name: citation.name, span: citation.mentionSpan,
    sourceUrl: citation.sourceUrl, sourceClass: citation.sourceClass, publishedAt: citation.publishedAt,
    pageStart: citation.pageStart, pageEnd: citation.pageEnd, ...(citation.tenurePeriod ? { tenurePeriod: citation.tenurePeriod } : {}) };
}

/** Propagate deadline cancellation to the shared reader's underlying requests. */
async function readWithinDeadline(repository: ConnectionRepository, entityId: string, limit: number, timeoutMs: number) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const work = repository.lookupEntityEvidence(entityId, limit, null, { signal: controller.signal }).catch(() => null);
    const timeout = new Promise<null>(resolve => {
      timer = setTimeout(() => { resolve(null); controller.abort(); }, timeoutMs);
    });
    return await Promise.race([work, timeout]);
  } catch { return null; }
  finally { clearTimeout(timer); controller.abort(); }
}

/** Null means unavailable; an empty page is a successful lookup and retains its scan cursor. */
export async function loadEntityDetailEvidence(repository: ConnectionRepository, entityId: string): Promise<DashboardEntityEvidence | null> {
  if (!entityDiscoveryEnabled()) return null;
  const page = await readWithinDeadline(repository, entityId, DASHBOARD_EVIDENCE_LIMITS.detail, DASHBOARD_EVIDENCE_LIMITS.detailTimeoutMs);
  return page ? { citations: page.citations.map(toDashboardCitation), nextCursor: page.nextCursor, ...(page.appointments ? { appointments: page.appointments } : {}) } : null;
}

function preview(page: EntityEvidencePage | null): DashboardWatchlistEvidencePreview | null {
  if (!page) return null;
  const latest = page.citations.map(toDashboardCitation);
  return { previewCount: latest.length, latest, nextCursor: page.nextCursor, ...(page.appointments ? { appointments: page.appointments } : {}) };
}

/** At most ten distinct identities, three simultaneous readers and four bounded waves. */
export async function loadWatchlistEvidencePreviews(repository: ConnectionRepository, entityIds: string[]) {
  const result = new Map<string, DashboardWatchlistEvidencePreview | null>(entityIds.map(id => [id, null]));
  if (!entityDiscoveryEnabled()) return result;
  const batch = [...result.keys()].slice(0, DASHBOARD_EVIDENCE_LIMITS.maxWatchlistEntities);
  let next = 0;
  async function worker() {
    while (next < batch.length) {
      const id = batch[next++];
      const page = await readWithinDeadline(repository, id, DASHBOARD_EVIDENCE_LIMITS.watchlist, DASHBOARD_EVIDENCE_LIMITS.watchlistEntityTimeoutMs);
      result.set(id, preview(page));
    }
  }
  await Promise.all(Array.from({ length: Math.min(batch.length, DASHBOARD_EVIDENCE_LIMITS.concurrency) }, worker));
  return result;
}
