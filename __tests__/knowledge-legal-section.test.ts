import { afterEach, expect, it, vi } from 'vitest';
import { buildKnowledgeRows, createFakeKnowledgeClient, type CorpusPassage } from './document-retrieval-harness';
const h = vi.hoisted(() => ({ current: null as ReturnType<typeof createFakeKnowledgeClient> | null }));
vi.mock('@supabase/supabase-js', () => ({ createClient: () => ({
  from: (table: string) => h.current!.client.from(table),
  rpc: (name: string, args: Record<string, unknown>) => h.current!.client.rpc(name, args),
}) }));
vi.mock('@/lib/knowledge/embed', async () => {
  const { suppliedVector } = await import('./document-retrieval-harness');
  return { embedText: async (query: string) => suppliedVector(query) };
});
vi.mock('@/lib/knowledge/extract-keywords', () => ({ extractKeywords: async () => { throw Error('unexpected call'); } }));
import { searchKnowledgeBaseHybrid } from '@/lib/knowledge/search';
import { requestedLegalSectionStart } from '@/lib/knowledge/enumerated-passage';
const title = 'Protection of Personal Information Act 4 of 2013';
const operative = '2 Purpose of Act The purpose of this Act is to- (a) safeguard privacy; (b) regulate processing; (c) provide rights and remedies; and (d) establish enforcement measures.';
const distractors = [
  'TABLE OF CONTENTS CHAPTER 1 DEFINITIONS AND PURPOSE 1 Definitions 2 Purpose of Act CHAPTER 2 APPLICATION PROVISIONS 3 Application and interpretation of Act 4 Lawful processing of personal information',
  'Condition 2 Processing limitation 9 Lawfulness of processing Personal information must be processed lawfully. The purposes of POPIA are addressed in section 2.',
  '2. Substitutes section 10. 3. Amends section 11. 4. Repeals section 12.',
];
afterEach(() => vi.restoreAllMocks());
it('distinguishes operative section text from contents, condition numbers and amendment schedules', () => {
  for (const text of distractors) expect(requestedLegalSectionStart(text, 'List all purposes of POPIA in section 2.')).toBeNull();
  expect(requestedLegalSectionStart(operative, 'List all purposes of POPIA in section 2.')).toBe(0);
});
it('delivers the requested section before distractors and excludes unrelated manifesto corroboration', async () => {
  const rows = [...distractors, operative, '2 Purpose of Act The purpose is discussed by this manifesto.'].map((content, index): CorpusPassage => ({
    id: `legal-${index}`, source_title: index === 4 ? 'ACDP 2026 Local Government Elections Manifesto' : title,
    document_type: index === 4 ? 'manifesto' : 'legislation', chunk_index: index, content,
    created_at: '2026-09-30T00:00:00Z', origin: 'synthetic', full_chunk_sha256: '0'.repeat(64), excerpt_offset: 0,
  }));
  h.current = createFakeKnowledgeClient(buildKnowledgeRows(rows));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const response = await searchKnowledgeBaseHybrid('List all purposes of POPIA in section 2.', 6, 'POPIA purposes section');
  expect(response.results[0].content).toBe(operative);
  expect(response.sources).toEqual([title]);
});
