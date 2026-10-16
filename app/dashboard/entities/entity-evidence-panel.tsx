'use client';

import { useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import type { DashboardEntityEvidence, DashboardEvidenceCitation } from '@/lib/entities/dashboard-evidence';

interface Props { entityId: string; initialEvidence: DashboardEntityEvidence | null }
const evidencePage = z.object({
  citations: z.array(z.object({
    connectionId: z.string().min(1), identityKey: z.string().min(1), sourceId: z.string().min(1),
    name: z.string(), contextText: z.string(), mentionSpan: z.object({ start: z.number(), end: z.number(), text: z.string() }),
    sourceUrl: z.string(), sourceClass: z.enum(['document', 'news', 'parliament']), publishedAt: z.string(),
    pageStart: z.number().int().positive().nullable(), pageEnd: z.number().int().positive().nullable(),
  })).max(5), nextCursor: z.string().max(120).nullable(),
});

function unique(citations: DashboardEvidenceCitation[]) {
  return [...new Map(citations.map(citation => [citation.connectionId, citation])).values()];
}
function safeHref(url: string) {
  try { return ['https:', 'http:'].includes(new URL(url).protocol) ? url : null; }
  catch { return null; }
}
function EvidenceCitation({ citation }: { citation: DashboardEvidenceCitation }) {
  const href = safeHref(citation.sourceUrl);
  const date = new Date(citation.publishedAt);
  const label = Number.isNaN(date.getTime()) ? citation.publishedAt : date.toLocaleDateString('en-ZA', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  let pages: string | null = null;
  if (citation.pageStart !== null && citation.pageEnd !== null) {
    pages = citation.pageStart === citation.pageEnd ? `p. ${citation.pageStart}` : `pp. ${citation.pageStart}–${citation.pageEnd}`;
  }
  return <article className="py-3" style={{ borderBottom: '1px solid var(--op-border)' }}>
    <div className="flex flex-wrap items-center gap-2 mb-1.5">
      <span style={{ fontSize: 12, color: 'var(--op-text-primary)' }}>{citation.name}</span>
      <span className="op-ent-meta">{citation.sourceClass}</span>
      <time className="op-ent-meta" dateTime={citation.publishedAt}>{label}</time>
      {pages && <span className="op-ent-meta">{pages}</span>}
    </div>
    <blockquote style={{ margin: 0, fontSize: 12, lineHeight: 1.6, color: 'var(--op-text-primary)', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{citation.passage}</blockquote>
    <div className="mt-1.5" style={{ fontSize: 11, overflowWrap: 'anywhere', color: 'var(--op-text-label)' }}>
      {href ? <a href={href} target="_blank" rel="noopener noreferrer" className="hover:underline">View source</a> : <span>{citation.sourceUrl}</span>}
    </div>
  </article>;
}

function EvidenceSession({ entityId, initialEvidence }: Props) {
  const [citations, setCitations] = useState(() => unique(initialEvidence?.citations ?? []));
  const [cursor, setCursor] = useState(initialEvidence?.nextCursor ?? null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => { request.current?.abort(); }, []);

  async function loadMore() {
    if (!cursor || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setLoading(true); setError(false);
    try {
      const query = new URLSearchParams({ id: entityId, limit: '5', cursor });
      const response = await fetch('/api/entities/evidence?' + query, { signal: controller.signal });
      if (!response.ok) throw new Error('EVIDENCE_UNAVAILABLE');
      const page = evidencePage.parse(await response.json());
      if (controller.signal.aborted) return;
      if (page.nextCursor === cursor) throw new Error('EVIDENCE_CURSOR_STALLED');
      const incoming = page.citations.map(({ contextText, mentionSpan, ...citation }) => ({ ...citation, passage: contextText, span: mentionSpan }));
      setCitations(previous => unique([...previous, ...incoming]));
      setCursor(page.nextCursor);
    } catch {
      if (!controller.signal.aborted) setError(true);
    } finally {
      if (request.current === controller) request.current = null;
      if (!controller.signal.aborted) setLoading(false);
    }
  }

  let message: string | null = null;
  if (initialEvidence === null) message = 'Source evidence is currently unavailable.';
  else if (!citations.length && !initialEvidence.appointments?.length) message = cursor ? 'No attributable passages on this page. More records are available to check.' : 'No attributable passages found in the available evidence.';
  let buttonLabel = error ? 'Retry' : 'Load more evidence';
  if (loading) buttonLabel = 'Loading evidence…';

  return <section aria-label="Attributable evidence" className="mb-8">
    <h2 className="op-ent-label mb-3">ATTRIBUTABLE EVIDENCE</h2>
    {message && <p style={{ fontSize: 12, color: 'var(--op-text-label)' }}>{message}</p>}
    {citations.length > 0 && <p className="mb-3" style={{ fontSize: 12, color: 'var(--op-text-label)' }}>Passages from documents, reporting and parliamentary records. Statements are attributed to their sources.</p>}
    {(initialEvidence?.appointments ?? []).map(appointment => <article key={appointment.id} className="py-3" style={{ borderBottom: '1px solid var(--op-border)' }}>
      <p style={{ fontSize: 12, color: 'var(--op-text-primary)' }}>{appointment.title} — appointment recorded from <time dateTime={appointment.effectiveDate} style={{ whiteSpace: 'nowrap' }}>{appointment.effectiveDate}</time></p>
      <blockquote style={{ margin: 0, fontSize: 12, lineHeight: 1.6, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{appointment.sourceText}</blockquote>
      {appointment.tenurePeriods?.map(period => <p key={period.intervalId} className="op-ent-meta mt-1.5">Earlier period reported by this source: {period.startDate} to {period.endDate}.</p>)}
      {safeHref(appointment.sourceUrl) && <a href={appointment.sourceUrl} target="_blank" rel="noopener noreferrer" className="op-ent-meta hover:underline">View official source</a>}
    </article>)}
    {citations.map(citation => <EvidenceCitation key={citation.connectionId} citation={citation} />)}
    <div className="mt-3" aria-live="polite">
      {error && <p role="alert" style={{ fontSize: 12, color: 'var(--op-negative)' }}>Could not load additional evidence.</p>}
      {cursor && <button type="button" onClick={loadMore} disabled={loading} className="op-ent-action" style={{ fontSize: 11 }}>
        {buttonLabel}
      </button>}
    </div>
  </section>;
}

/** Remount on a changed entity or refreshed initial evidence; old requests are cancelled on cleanup. */
export default function EntityEvidencePanel(props: Props) {
  return <EvidenceSession key={props.entityId + ':' + JSON.stringify(props.initialEvidence)} {...props} />;
}
