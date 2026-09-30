import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildKnowledgeRows, createFakeKnowledgeClient, type CorpusPassage } from './document-retrieval-harness';

const h = vi.hoisted(() => ({ current: null as ReturnType<typeof createFakeKnowledgeClient> | null }));
vi.mock('@supabase/supabase-js', () => ({ createClient: () => ({
  from: (table: string) => h.current!.client.from(table), rpc: (name: string, args: Record<string, unknown>) => h.current!.client.rpc(name, args),
}) }));
vi.mock('@/lib/knowledge/embed', () => ({ embedText: async () => [0.1] }));
vi.mock('@/lib/knowledge/extract-keywords', () => ({ extractKeywords: async () => { throw Error('unexpected provider call'); } }));
import { searchKnowledgeBaseHybrid } from '@/lib/knowledge/search';

function passage(index: number, content: string): CorpusPassage {
  return { id: `constitution-${index}`, source_title: 'Constitution of the Republic of South Africa, 1996', document_type: 'legislation', chunk_index: index,
    created_at: '2026-09-30T00:00:00Z', origin: 'synthetic', full_chunk_sha256: '0'.repeat(64), excerpt_offset: 0, content };
}
beforeEach(() => {
  h.current = createFakeKnowledgeClient(buildKnowledgeRows([
    passage(62, 'Objects of local government 152. (1) The objects of local government are— (a) to provide democratic and accountable government for local communities; (b) to ensure the provision of services to communities in a sustainable manner; (c) to promote social and economic development; (d) to promote a safe and healthy environment; and (e) to encourage the involvement of communities and community organisations in the matters of local government. (2) A municipality must strive, within its financial and administrative capacity, to achieve the objects set out in subsection (1).'),
    passage(77, 'Chapter 9: State Institutions Supporting Constitutional Democracy. The Public Protector, South African Human Rights Commission, Commission for Gender Equality, Auditor-General and Electoral Commission. These institutions are independent, and subject only to the Constitution and the law, and must be impartial and exercise their powers without fear, favour or prejudice.'),
  ]));
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

it('does not turn a section 152 question into a Chapter 9 priority lookup', async () => {
  const result = await searchKnowledgeBaseHybrid('What objectives of local government does section 152 of the Constitution of the Republic of South Africa, 1996 set out?', 1, 'local government section 152');
  expect(result.results[0]?.chunk_index).toBe(62);
  expect(result.results[0]?.content).toContain('financial and administrative capacity');
});
it('preserves the actual Chapter 9 independence question', async () => {
  const result = await searchKnowledgeBaseHybrid('What does Chapter 9 of the Constitution say about the independence of state institutions?', 1, 'Chapter 9 institutions independent');
  expect(result.results[0]?.chunk_index).toBe(77);
  expect(result.results[0]?.content).toContain('without fear, favour or prejudice');
});
