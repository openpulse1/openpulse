import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import EntityEvidencePanel from '@/app/dashboard/entities/entity-evidence-panel';
import type { DashboardEvidenceCitation } from '@/lib/entities/dashboard-evidence';
const citation: DashboardEvidenceCitation = { connectionId: 'connection', identityKey: 'identity', sourceId: 'source', name: 'Zoë Dlamini',
  passage: '<script>alert(1)</script>\nExact source text.', span: { start: 0, end: 3, text: 'Zoë' }, sourceUrl: 'https://source.test/doc',
  sourceClass: 'document', publishedAt: '2026-10-12T23:00:00Z', pageStart: 7, pageEnd: 8 };
const render = (citations = [citation], nextCursor: string | null = null) => renderToStaticMarkup(createElement(EntityEvidencePanel, { entityId: 'entity', initialEvidence: { citations, nextCursor } }));
describe('actual evidence panel rendering', () => {
  it('renders exact escaped source text, attribution and physical pages', () => {
    const html = render(); expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;\nExact source text.');
    expect(html).not.toContain('<script>'); expect(html).toContain('pp. 7–8'); expect(html).toContain('href="https://source.test/doc"');
    expect(html).toContain('2026-10-12T23:00:00Z'); expect(html).not.toContain('verified official registers');
  });
  it.each(['javascript:alert(1)', 'data:text/html,test', 'invalid'])('renders unsafe URL as text: %s', sourceUrl => {
    const html = render([{ ...citation, sourceUrl }]); expect(html).not.toContain('href='); expect(html).toContain(sourceUrl);
  });
  it('preserves HTTP links and singular page references', () => {
    const html = render([{ ...citation, sourceUrl: 'http://source.test/doc', pageEnd: 7 }]);
    expect(html).toContain('href="http://source.test/doc"'); expect(html).toContain('p. 7');
  });
  it('distinguishes unavailable from an empty completed scan', () => {
    const html = renderToStaticMarkup(createElement(EntityEvidencePanel, { entityId: 'entity', initialEvidence: null }));
    expect(html).toContain('currently unavailable'); expect(render([])).toContain('No attributable passages found');
  });
  it('keeps continuation available on empty filtered pages', () => {
    const html = render([], 'cursor'); expect(html).toContain('More records are available to check.'); expect(html).toContain('Load more evidence');
  });
  it('deduplicates the initial response by connection ID', () => {
    expect(render([citation, citation]).match(/<article/g)).toHaveLength(1);
  });
});
