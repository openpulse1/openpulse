import { createHash } from 'node:crypto';
import { beforeEach, expect, it, vi } from 'vitest';
import { createFakeKnowledgeClient, type KnowledgeRowFixture } from './document-retrieval-harness';
import fixture from './fixtures/knowledge-amount-recall.json';
import contents from './fixtures/knowledge-contents-listings.json';
import funding from './fixtures/knowledge-funding-amounts.json';
const h = vi.hoisted(() => ({ client: null as unknown, rpc: [] as KnowledgeRowFixture[] }));
vi.mock('@supabase/supabase-js', () => ({ createClient: () => ({
  from: (table: string) => (h.client as ReturnType<typeof createFakeKnowledgeClient>['client']).from(table),
  rpc: async () => ({ data: h.rpc.map((row, index) => ({ ...row, vector_rank: index + 1, rrf_score: 0.03 })), error: null }),
}) }));
vi.mock('@/lib/knowledge/embed', () => ({ embedText: async () => [0.1] }));
vi.mock('@/lib/knowledge/extract-keywords', () => ({ extractKeywords: async () => '' }));
import { searchKnowledgeBaseHybrid } from '@/lib/knowledge/search';
const rows: KnowledgeRowFixture[] = fixture.rows.map(row => ({ ...row, passage_id: row.id,
  title: row.source_title, created_at: '2026-09-24T00:00:00Z', topic_tags: [], embedding: [0.1], classification_status: 'test' }));
beforeEach(() => { h.client = createFakeKnowledgeClient(rows).client; });
it('frozen payment evidence retains its independent content hashes', () => {
  for (const row of fixture.rows) expect(createHash('sha256').update(row.content).digest('hex')).toBe(row.sha256);
});
it('specific-work payment questions prioritise the requested payment over a two-contract aggregate', async () => {
  const c = fixture.cases.find(c => c.id === 'E5')!;
  h.rpc = c.rpc_ids.map(id => rows.find(row => row.id === id)!);
  const { results } = await searchKnowledgeBaseHybrid(c.query, 6, 'Trillian Corporate Plan payment Eskom');
  expect(results[0].content).toContain('Trillian (not Regiments) paid R30.6 million');
  expect(results[0].content).toContain('Corporate Plan');
});
it('the explicitly combined-contract question retains its combined payment evidence', async () => {
  const c = fixture.cases.find(c => c.id === 'E10')!;
  h.rpc = c.rpc_ids.map(id => rows.find(row => row.id === id)!);
  const { results } = await searchKnowledgeBaseHybrid(c.query, 6, 'Trillian McKinsey MSA Corporate Plan contracts Eskom payments');
  expect(results[0].content).toContain('MSA and Corporate Plan contracts');
  expect(results[0].content).toContain('related payments to Trillian account for R595.2 million');
});

it('does not deliver contents listings as evidence for a payment question, on either retrieval leg', async () => {
  const pointers: KnowledgeRowFixture[] = contents.rows.map(row => ({ ...row,
    source_title: row.source, document_type: row.source_type, passage_id: row.id,
    title: row.source, created_at: '2026-09-24T00:00:00Z', topic_tags: [],
    embedding: [0.1], classification_status: 'test' }));
  for (const row of contents.rows) expect(createHash('sha256').update(row.content).digest('hex')).toBe(row.sha256);
  h.client = createFakeKnowledgeClient([...rows, ...pointers]).client;
  h.rpc = [...pointers, ...rows];
  const c = fixture.cases.find(c => c.id === 'E10')!;
  const { results } = await searchKnowledgeBaseHybrid(c.query, 6, 'Trillian McKinsey MSA Corporate Plan contracts Eskom payments');
  for (const pointer of pointers) expect(results.map(row => row.id)).not.toContain(pointer.id);
  expect(results[0].content).toContain('related payments to Trillian account for R595.2 million');
});

it('retains a contents listing when the user explicitly requests the table of contents', async () => {
  const source = contents.rows[0];
  const pointer: KnowledgeRowFixture = { ...source, source_title: source.source, document_type: source.source_type,
    passage_id: source.id, title: source.source, created_at: '2026-09-24T00:00:00Z', topic_tags: [],
    embedding: [0.1], classification_status: 'test' };
  h.client = createFakeKnowledgeClient([pointer, ...rows]).client;
  h.rpc = [pointer];
  const { results } = await searchKnowledgeBaseHybrid('Show the table of contents of the Zondo Commission report', 6, 'Zondo report contents');
  expect(results.map(row => row.id)).toContain(pointer.id);
});

it('retains substantive evidence with a short contents quotation', async () => {
  const source = rows.find(row => row.content.includes('related payments to Trillian account for R595.2 million'))!;
  const mixed = { ...source, id: 'mixed-contents-quotation', content: contents.rows[0].content
    + ' The report examines contracts and records the source of each payment.'.repeat(150) + ' ' + source.content };
  h.client = createFakeKnowledgeClient([mixed]).client;
  h.rpc = [mixed];
  const { results } = await searchKnowledgeBaseHybrid(fixture.cases.find(c => c.id === 'E10')!.query, 6, 'Trillian McKinsey MSA Corporate Plan');
  expect(results.map(row => row.id)).toContain(mixed.id);
});

it('prioritises both requested funding populations over a nearby chart and aggregate', async () => {
  const captured: KnowledgeRowFixture[] = funding.rows.map(row => ({ ...row, passage_id: row.id,
    title: row.source_title, created_at: '2026-09-24T00:00:00Z', topic_tags: [], embedding: [0.1], classification_status: 'test' }));
  for (const row of funding.rows) expect(createHash('sha256').update(row.content).digest('hex')).toBe(row.sha256);
  h.client = createFakeKnowledgeClient(captured).client;
  h.rpc = captured;
  const { results } = await searchKnowledgeBaseHybrid(funding.query, 6, 'public funding represented parties private funding 2023 2024', { documentQuery: true });
  expect(results[0].id).toBe('d93411e3-cb1b-4355-8c5e-7929bcbe1a1d');
  expect(results[0].content).toContain('cannot account for noncompliance');
  expect(results[0].content).toContain('R2,187,547,383');
  expect(results[0].content).toContain('R1,054,778,069');
});
