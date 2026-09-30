import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildKnowledgeRows, createFakeKnowledgeClient, type CorpusPassage } from './document-retrieval-harness';

const h = vi.hoisted(() => ({ current: null as ReturnType<typeof createFakeKnowledgeClient> | null }));
vi.mock('@supabase/supabase-js', () => ({ createClient: () => ({
  from: (table: string) => h.current!.client.from(table), rpc: (name: string, args: Record<string, unknown>) => h.current!.client.rpc(name, args),
}) }));
vi.mock('@/lib/knowledge/embed', () => ({ embedText: async () => [0.1] }));
vi.mock('@/lib/knowledge/extract-keywords', () => ({ extractKeywords: async () => { throw Error('unexpected call'); } }));
import { isDocumentKnowledgeQuery, searchKnowledgeBaseHybrid } from '@/lib/knowledge/search';

const speech = 'State of the Nation Address Highlights (2026)';
const budget = 'National Budget Speech 2026';
function passage(source: string, type: string, index: number, content: string): CorpusPassage {
  return { id: `${source}:${index}`, source_title: source, document_type: type, chunk_index: index,
    created_at: '2026-09-30T00:00:00Z', origin: 'synthetic', full_chunk_sha256: '0'.repeat(64), excerpt_offset: 0, content };
}
beforeEach(() => {
  h.current = createFakeKnowledgeClient(buildKnowledgeRows([
    passage(speech, 'speech', 0, 'Over three years, government is committing more than R1 trillion in public investment to build and maintain infrastructure.'),
    ...Array.from({ length: 8 }, (_, index) => passage(budget, 'budget', index, 'Public infrastructure investment over three years will exceed R1 trillion. Public investment in infrastructure covers provinces and municipalities.')),
  ]));
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

it('treats a named speech as a document question and excludes a similar budget', async () => {
  const query = 'How much public infrastructure investment over three years is stated in the State of the Nation Address Highlights (2026)?';
  expect(isDocumentKnowledgeQuery(query)).toBe(true);
  const result = await searchKnowledgeBaseHybrid(query, 6, 'public infrastructure investment');
  expect(result.sources).toEqual([speech]);
  expect(result.results[0]?.content).toContain('more than R1 trillion');
  expect(result.results).toHaveLength(1);
});
it('keeps both explicitly named sources for a comparison', async () => {
  const result = await searchKnowledgeBaseHybrid(`Compare ${speech} with ${budget} on infrastructure investment`, 2, 'infrastructure investment');
  expect(new Set(result.sources)).toEqual(new Set([speech, budget]));
});
it('respects document-class restrictions instead of replacing an excluded named source', async () => {
  const result = await searchKnowledgeBaseHybrid(`What infrastructure investment is in ${speech}?`, 6, 'infrastructure investment', { documentTypes: ['budget'] });
  expect(result.results).toEqual([]);
});
