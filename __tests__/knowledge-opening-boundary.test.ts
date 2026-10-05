import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import captured from './fixtures/manifesto-opening-boundary.json';
import leading from './fixtures/manifesto-leading-fragment.json';
import { selectKnowledgeResultExcerpt } from '@/lib/knowledge/search';
const result = { ...captured.row, similarity: 0.8, retrieval_method: 'source_title' as const };

it('does not attach an opening action with a missing actor to a later policy', () => {
  expect(createHash('sha256').update(leading.row.content).digest('hex')).toBe(leading.row.sha256);
  const excerpt = selectKnowledgeResultExcerpt({ ...leading.row, similarity: 0.8, retrieval_method: 'source_title' }, 'compare the 2026 manifestos', 850);
  expect(excerpt).toContain('Municipalities in distress should start developing a Financial Recovery and Delivery Plan with clear actions and timeframes.');
  expect(excerpt).not.toContain('public mayoral imbizo');
  for (const span of excerpt.replace(/ …$/, '').split('\n[…]\n').map(part => part.replace(/^… /, ''))) {
    expect(leading.row.content).toContain(span);
  }
  expect(excerpt.length).toBeLessThanOrEqual(850);
});

it.each(['compare the 2026 manifestos', 'all 2026 manifestos compare'])('does not deliver a cut-off opening commitment for %s', query => {
  expect(createHash('sha256').update(captured.row.content).digest('hex')).toBe(captured.row.sha256);
  const excerpt = selectKnowledgeResultExcerpt(result, query, 850);
  expect(excerpt).toContain('administered fairly, transparently, and timeously.');
  expect(excerpt).not.toContain('Leveraging');
  expect(excerpt.endsWith(' …')).toBe(true);
  expect(captured.row.content).toContain(excerpt.slice(0, -2));
  expect(excerpt.length).toBeLessThanOrEqual(850);
});
it('keeps a bullet condition with its action and marks the discarded continuation', () => {
  const statement = '• Protect reporting officials; where lawful and within available resources;';
  const content = statement + ' • Extend support ' + 'to communities '.repeat(30);
  const excerpt = selectKnowledgeResultExcerpt({ ...result, content }, 'manifestos comparison', statement.length + 25);
  expect(excerpt).toBe(statement + ' …');
});
it('marks an oversized unbroken source sentence without inventing a completed word', () => {
  const content = 'Transport investment includes ' + 'neighbourhood '.repeat(20) + 'improvements.';
  const excerpt = selectKnowledgeResultExcerpt({ ...result, content }, 'manifestos comparison', 55);
  expect(excerpt.endsWith(' …')).toBe(true);
  expect(content).toContain(excerpt.slice(0, -2));
  expect(excerpt).not.toContain('neighb …');
  expect(excerpt.length).toBeLessThanOrEqual(55);
});
