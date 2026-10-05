import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import captured from './fixtures/manifesto-bullet-boundary.json';
import { selectKnowledgeResultExcerpt, type SearchResult } from '@/lib/knowledge/search';

const result: SearchResult = { ...captured.row, similarity: 0.8, retrieval_method: 'source_title' };

it.each(['compare 2026 manifestos', 'What does the ACDP 2026 manifesto say about protection for whistleblowers?'])('delivers the complete action or omits the bullet for %s', query => {
  expect(createHash('sha256').update(result.content).digest('hex')).toBe(captured.content_sha256);
  const excerpt = selectKnowledgeResultExcerpt(result, query, 850);
  if (excerpt.includes('whistleblowers') || query.includes('whistleblowers')) {
    expect(excerpt).toContain('Provide effective protection for municipal audit and forensic officials and whistleblowers who are at risk;');
  }
  expect(excerpt.length).toBeLessThanOrEqual(850);
  for (const span of excerpt.replace(/ …$/, '').split('\n[…]\n').map(part => part.replace(/^… /, ''))) {
    expect(result.content).toContain(span);
  }
});

it.each(['•', '▪', '●'])('retains the condition inside a %s bullet instead of splitting at an internal semicolon', bullet => {
  const commitment = `${bullet} Provide protection for audit officials; only where lawful and within available municipal resources;`;
  const content = 'Oversight supports reliable services.' + ` ${bullet} Review administrative coordination;`.repeat(20)
    + ' ' + commitment + ` ${bullet} Maintain community facilities;`.repeat(20);
  const excerpt = selectKnowledgeResultExcerpt({ ...result, content }, 'What does the ACDP 2026 manifesto say about protection for audit officials?', 500);
  expect(excerpt).toContain(commitment);
  expect(excerpt.length).toBeLessThanOrEqual(500);
});
