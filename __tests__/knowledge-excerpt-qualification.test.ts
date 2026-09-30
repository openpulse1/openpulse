import { expect, it } from 'vitest';
import { selectKnowledgeResultExcerpt, type SearchResult } from '@/lib/knowledge/search';

it('keeps the municipal funding denominator beside a later allocation target', () => {
  const introduction = 'Municipal infrastructure supports local enterprise and economic development.';
  const denominator = 'Municipalities currently receive about 9% of the funds allocated by parliament to the national, provincial and local governments.';
  const target = 'The EFF will continue to advocate in Parliament for the increase of this allocation to at least 15%, which would free up more resources for essential services like roads, water, electricity, and housing.';
  const content = introduction + ' Administrative coordination improves reliable public services.'.repeat(16)
    + ' ' + denominator + ' ' + target + ' Technical oversight supports infrastructure maintenance.'.repeat(20);
  const result: SearchResult = { id: 'public-passage', content, source: 'EFF 2026 Local Government Elections Manifesto (24 July 2026 edition)', source_type: 'manifesto', chunk_index: 23, similarity: 0.03, retrieval_method: 'keyword' };
  const excerpt = selectKnowledgeResultExcerpt(result, 'What does the EFF 2026 local government manifesto say about the water allocation?', 850);
  expect(excerpt).toContain(denominator);
  expect(excerpt).toContain(target);
  expect(excerpt.length).toBeLessThanOrEqual(850);
  for (const span of excerpt.replace(/ …$/, '').split('\n[…]\n').map(part => part.replace(/^… /, ''))) expect(content).toContain(span);
});
