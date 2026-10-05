import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import captured from './fixtures/manifesto-cross-cycle-clauses.json';
import { selectKnowledgeResultExcerpt, type SearchResult } from '@/lib/knowledge/search';

const source = captured.rows.find(row => row.chunk_index === 15)!;
const result: SearchResult = {
  id: source.id, source: source.source_title, source_type: 'manifesto',
  content: source.content, chunk_index: source.chunk_index,
  similarity: 0.8, retrieval_method: 'source_title',
};
const query = 'Compare the ANC 2024 manifesto with the ANC 2026 local government manifesto on water';

it.each([850, 1000])('retains the actor of a later single-topic commitment at %i characters', limit => {
  expect(createHash('sha256').update(source.content).digest('hex')).toBe(source.sha256);
  const excerpt = selectKnowledgeResultExcerpt(result, query, limit);
  expect(excerpt.length).toBeLessThanOrEqual(limit);
  expect(excerpt).toContain('National and provincial government will be given more powers to intervene to provide clean water');
  expect(excerpt).toContain('maintaining and expanding subsidised basic services');
});

it('does not manufacture an actor or continuation absent from the source', () => {
  const partial = captured.rows.find(row => row.chunk_index === 16)!;
  const excerpt = selectKnowledgeResultExcerpt({ ...result, content: partial.content, chunk_index: 16 }, query, 850);
  expect(excerpt).not.toContain('National and provincial government');
  expect(excerpt).toContain('more powers to intervene to provide clean water');
});
