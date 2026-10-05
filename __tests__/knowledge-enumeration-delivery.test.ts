import { expect, it } from 'vitest';
import { selectKnowledgeResultExcerpt, type SearchResult } from '@/lib/knowledge/search';
import { buildSystemPrompt } from '@/lib/ai/agent-prompt';
import type { AgentContext } from '@/types';

const items = '(a) provide democratic and accountable government;\n(b) ensure sustainable services;\n(c) promote social and economic development;\n(d) promote a safe and healthy environment;\n(e) encourage community involvement in local government.';
const content = 'Unrelated opening sentence. '.repeat(70) + '\n152. Objects of local government\n(1) The objects of local government are to\n' + items + '\n\n(2) A municipality must strive within its financial and administrative capacity.';
const result: SearchResult = { id: 'constitution', source: 'Constitution of the Republic of South Africa, 1996', source_type: 'legislation', content, chunk_index: 0, similarity: 0.8, retrieval_method: 'keyword' };
const context = { client: { id: 'fixture', name: 'Fixture', plan: 'tier2' }, client_memory: [], watchlist: [], recent_alerts: [], top_articles: [], recent_narratives: [],
  pipeline_stats: { total_articles: 0, articles_last_24h: 0, active_feeds: 0 }, context_window_date: '2026-09-30', is_document_grounded_query: true,
  user_query: 'List all five objects of local government in section 152' } satisfies AgentContext;

it.each([350, 600, 850, 1000])('the complete list survives selection and prompt delivery at %i characters', limit => {
  const excerpt = selectKnowledgeResultExcerpt(result, context.user_query, limit);
  expect(excerpt.length).toBeLessThanOrEqual(limit);
  for (const letter of 'abcde') expect(excerpt).toContain(`(${letter})`);
  expect(excerpt).toContain('encourage community involvement');
  const system = buildSystemPrompt({ ...context, knowledge_chunks: [{ document_name: result.source, source_type: 'legislation', chunk_text: excerpt }] }, [], 'query', 0, { quiet: true });
  expect(system).toContain(items); expect(system).toContain('include every delivered item');
});
it('marks a list that cannot fit instead of silently claiming it is complete', () => {
  const excerpt = selectKnowledgeResultExcerpt(result, context.user_query, 140);
  expect(excerpt.length).toBeLessThanOrEqual(140); expect(excerpt).toContain('[Incomplete source list:');
});
it('keeps a complete source list in the whole-chunk delivery path', () => {
  const system = buildSystemPrompt({ ...context, knowledge_chunks: [{ document_name: result.source, source_type: 'legislation', chunk_text: content }] }, [], 'query', 0, { quiet: true });
  expect(system).toContain(items);
});
it('does not transform isolated subsection references into a claimed list', () => {
  const prose = 'Subsection (1) permits consultation. Related subsection (3) imposes duties. ' + 'Ordinary administrative context. '.repeat(40);
  const excerpt = selectKnowledgeResultExcerpt({ ...result, content: prose }, 'What does subsection (3) require?', 350);
  expect(excerpt.length).toBeLessThanOrEqual(350); expect(excerpt).not.toContain('Incomplete source list');
});

it('preserves outer alphabetic items across nested roman items in a requested section', () => {
  const list = '(a) safeguard privacy, subject to (i) balancing rights and (ii) protecting important interests; (b) regulate processing conditions; (c) provide rights and remedies; and (d) establish voluntary and compulsory enforcement measures.';
  const source = 'Unrelated introductory text. '.repeat(30) + '2 Purpose of Act The purpose of this Act is to- ' + list + ' 3 Application of Act Other rules follow. ' + 'Unrelated processing text. '.repeat(30);
  const excerpt = selectKnowledgeResultExcerpt({ ...result, content: source }, 'List all purposes of POPIA in section 2.', 450);
  expect(excerpt).toContain(list);
  expect(excerpt.length).toBeLessThanOrEqual(450);
  expect(excerpt).not.toContain('Incomplete source list');
});
