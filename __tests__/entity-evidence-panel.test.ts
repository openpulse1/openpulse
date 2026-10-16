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
  it('groups an alias and full-name mention of the same passage into one source', () => {
    const html = render([citation, { ...citation, connectionId: 'alias-connection', name: 'ZD' }]);
    expect(html.match(/<article/g)).toHaveLength(1);
    expect(html.match(/<blockquote/g)).toHaveLength(1);
    expect(html).toContain('source.test');
  });
  it('retains distinct passages under an expandable source group', () => {
    const html = render([citation, { ...citation, connectionId: 'second-connection', passage: 'Another exact passage.' }]);
    expect(html.match(/<article/g)).toHaveLength(1);
    expect(html).toContain('More excerpts from this source');
    expect(html).toContain('Another exact passage.');
  });
  it('keeps different physical pages and publication dates separate', () => {
    const html = render([citation, { ...citation, connectionId: 'page-two', pageStart: 9, pageEnd: 9 },
      { ...citation, connectionId: 'different-date', publishedAt: '2026-10-13T00:00:00Z' }]);
    expect(html.match(/<article/g)).toHaveLength(3);
  });
  it('previews a long passage around its exact Unicode mention', () => {
    const prefix = '🔥'.repeat(600);
    const passage = prefix + 'Zoë Dlamini' + ' continued'.repeat(100) + ' END OF FULL PASSAGE';
    const html = render([{ ...citation, passage, span: { start: 600, end: 611, text: 'Zoë Dlamini' } }]);
    expect(html).toContain('Zoë Dlamini');
    expect(html).toContain('Read full passage');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('END OF FULL PASSAGE');
    expect(html).not.toContain('�');
  });
});
