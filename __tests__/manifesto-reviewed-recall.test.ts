/** Frozen public chunks and unchanged reviewed anchors. This exercises the real
 * source fallback and prompt assembly, with production's filtered RPC absent.
 * Embeddings/database are offline models; this is not a live quality score. */
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createFakeKnowledgeClient, suppliedVector, type KnowledgeRowFixture } from './document-retrieval-harness';
import captured from './fixtures/manifesto-2026-reviewed-recall.json';
import type { AgentContext } from '@/types';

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
import { resolveAgentRequestScope } from '@/lib/ai/agent-request-scope';
import { buildSystemPrompt } from '@/lib/ai/agent-prompt';
import { MAX_FULL_KNOWLEDGE_CHUNK_CHARS, FULL_KNOWLEDGE_CHUNK_COUNT } from '@/lib/knowledge/delivery-limits';

const rows: KnowledgeRowFixture[] = captured.rows.map(row => ({ ...row,
  title: row.source_title, passage_id: row.id, topic_tags: [], created_at: captured.captured_at,
  classification_status: 'review', embedding: suppliedVector(row.content) }));
const normalise = (text: string) => text.toLowerCase().replace(/\s+/g, ' ');
beforeEach(() => {
  h.db = createFakeKnowledgeClient(rows, { filteredRpcAvailable: false });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

it('binds every public chunk and reviewed passage to the frozen bytes', () => {
  expect(rows).toHaveLength(231);
  expect(captured.cases).toHaveLength(27);
  for (const row of captured.rows) expect(createHash('sha256').update(row.content).digest('hex')).toBe(row.sha256);
  for (const c of captured.cases) expect(rows.some(row => row.source_title === c.expectSource && normalise(row.content).includes(normalise(c.anchor))), c.id).toBe(true);
});

it.each(captured.cases)('$id: delivers the original reviewed anchor through source selection and the prompt', async c => {
  const scope = resolveAgentRequestScope(c.query);
  const answer = await searchKnowledgeBaseHybrid(scope.retrievalQuery, 6, c.query,
    { documentTypes: ['manifesto'], manifestoIdentityQuery: scope.identityQuery });
  expect(answer.vectorFilterUnavailable).toBe(true);
  expect(answer.sources).toEqual([c.expectSource]);
  const knowledgeChunks = answer.results.map((row, index) => ({
    document_name: row.source, source_type: row.source_type, chunk_id: row.id, chunk_index: row.chunk_index ?? undefined,
    chunk_text: index < FULL_KNOWLEDGE_CHUNK_COUNT && row.content.length <= MAX_FULL_KNOWLEDGE_CHUNK_CHARS
      ? row.content.trim() : selectKnowledgeResultExcerpt(row, scope.retrievalQuery, 1000),
  }));
  const context: AgentContext = { client: { id: 'fixture', name: 'Fixture', plan: 'tier2' }, client_memory: [],
    watchlist: [], recent_alerts: [], top_articles: [], recent_narratives: [],
    pipeline_stats: { total_articles: 0, articles_last_24h: 0, active_feeds: 0 }, context_window_date: '2026-10-01',
    is_document_grounded_query: true, user_query: c.query, request_scope: scope,
    manifesto_source_titles: answer.sources, knowledge_chunks: knowledgeChunks };
  const prompt = buildSystemPrompt(context, [], 'query', 0, { quiet: true });
  expect(normalise(prompt), `${c.id}: selected chunks ${answer.results.map(row => row.chunk_index).join(',')}`).toContain(normalise(c.anchor));
});
