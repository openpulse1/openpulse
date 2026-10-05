import { createHash } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createFakeKnowledgeClient, suppliedVector, type KnowledgeRowFixture } from './document-retrieval-harness';
import captured from './fixtures/manifesto-actionsa-corruption-recall.json';

const h = vi.hoisted(() => ({ db: null as ReturnType<typeof createFakeKnowledgeClient> | null }));
vi.mock('@supabase/supabase-js', () => ({ createClient: () => ({
  from: (table: string) => h.db!.client.from(table),
  rpc: (name: string, args: Record<string, unknown>) => h.db!.client.rpc(name, args),
}) }));
vi.mock('@/lib/knowledge/embed', async () => {
  const { suppliedVector } = await import('./document-retrieval-harness');
  return { embedText: async (query: string) => suppliedVector(query) };
});
vi.mock('@/lib/knowledge/extract-keywords', () => ({ extractKeywords: async () => { throw new Error('UNEXPECTED_PROVIDER_CALL'); } }));
import { searchKnowledgeBaseHybrid, selectKnowledgeResultExcerpt } from '@/lib/knowledge/search';

beforeEach(() => {
  const rows: KnowledgeRowFixture[] = captured.rows.map(row => {
    expect(createHash('sha256').update(row.content).digest('hex')).toBe(row.sha256);
    return { ...row, title: row.source_title, passage_id: row.id, topic_tags: [],
      created_at: captured.captured_at, classification_status: 'review', embedding: suppliedVector(row.content) };
  });
  h.db = createFakeKnowledgeClient(rows, { filteredRpcAvailable: false });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

it.each([
  'What does the ActionSA 2026 local government manifesto say about fighting corruption?',
  'What does the ActionSA 2026 manifesto say about corruption?',
])('delivers substantive safeguards rather than only introductory promises: %s', async query => {
  const answer = await searchKnowledgeBaseHybrid(query, 6, 'ActionSA corruption', { documentTypes: ['manifesto'] });
  const detail = answer.results.map(row => row.content).join(' ');
  expect(detail, `selected chunks: ${answer.results.map(row => row.chunk_index).join(',')}`).toContain('Conducting compulsory lifestyle audits');
  expect(detail).toContain('Designing corruption out of municipal systems');
  const delivered = answer.results.map((row, index) => index < 2 ? row.content : selectKnowledgeResultExcerpt(row, query, 1000)).join(' ');
  expect(delivered).toContain('A government without corruption We will fight corruption, strengthen accountability');
  expect(delivered).toContain('Conducting compulsory lifestyle audits');
  expect(delivered).toContain('Designing corruption out of municipal systems');
  expect(answer.vectorFilterUnavailable).toBe(true);
  expect(answer.sources).toEqual(['ActionSA 2026 Local Government Elections Manifesto']);
});

it('still prioritises the water topic rather than importing corruption measures into every answer', async () => {
  const answer = await searchKnowledgeBaseHybrid('What does the ActionSA 2026 manifesto say about water?', 6, 'ActionSA water', { documentTypes: ['manifesto'] });
  expect(answer.results.slice(0, 2).some(row => /water (?:losses|infrastructure|supply|networks)/i.test(row.content))).toBe(true);
});
