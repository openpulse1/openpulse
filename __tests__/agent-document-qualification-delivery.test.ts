import { createHash } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { installNetworkTrap, makeSupabase, networkAttempts } from './agent-eval/harness';
import fixture from './fixtures/document-qualification-delivery.json';
import funding from './fixtures/knowledge-funding-amounts.json';

// Replay the actual retrieved rows to isolate excerpt selection, final request
// assembly and visible delivery. Generated-answer quality needs a live replay.
const h = vi.hoisted(() => ({ db: null as unknown, id: '', input: '', answer: '' }));
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => h.db }));
vi.mock('@/lib/auth/get-client', () => ({
  getCurrentClientOrThrow: async () => ({ id: 'tenant-a', userId: 'user-a', plan: 'tier2' }),
  handleAuthError: () => new Response('denied', { status: 401 }),
}));
vi.mock('@/lib/redis/paid-usage-guard', () => ({
  acquirePaidUsage: async () => ({ ok: true, token: 'offline' }), releasePaidUsage: async () => {},
}));
vi.mock('@/lib/knowledge/extract-keywords', () => ({ extractKeywords: async (query: string) => query }));
vi.mock('@/lib/knowledge/search', async original => ({
  ...await original<typeof import('@/lib/knowledge/search')>(),
  searchKnowledgeBaseHybrid: async (_query: string, _limit: number, _keywords: string, options?: { documentQuery?: boolean }) => {
    if (h.id === 'E2') expect(options?.documentQuery).toBe(true);
    const selected = h.id === 'E2' ? { retrieved_ids: funding.rows.map(row => row.id) } : fixture.cases.find(c => c.id === h.id)!;
    const results = selected.retrieved_ids.map(id => {
      const row = [...fixture.rows, ...funding.rows].find(r => r.id === id)!;
      return { id, source: row.source_title, source_type: row.document_type,
        content: row.content, chunk_index: row.chunk_index, similarity: 0.8 };
    });
    return { results, sources: [...new Set(results.map(r => r.source))] };
  },
  searchPmgContent: async () => [],
}));
vi.mock('@/lib/ai/agent-context', async original => ({
  ...await original<typeof import('@/lib/ai/agent-context')>(), updateClientPreferences: async () => {},
}));
vi.mock('@/lib/ai/agent-data-lifecycle', () => ({ persistGroundedMemories: async () => {} }));
vi.mock('@/lib/ai/pulse-provider', () => ({ generatePulseAnswer: async (system: string) => {
  h.input = system;
  return { text: h.answer, model: 'offline', tokensUsed: 0 };
} }));
import { POST } from '@/app/api/agent/chat/route';

beforeEach(() => {
  installNetworkTrap();
  h.input = ''; h.answer = 'Controlled output.';
  const { client } = makeSupabase({ articles: [], entities: [] });
  h.db = { ...client, from(table: string) {
    if (table !== 'knowledge_chunks') return client.from(table);
    const q = { select: () => q, eq: () => q, order: () => q, range: () => q,
      abortSignal: async () => ({ data: fixture.rows, error: null }) };
    return q;
  } };
  for (const name of ['log', 'warn', 'error', 'info'] as const) vi.spyOn(console, name).mockImplementation(() => {});
});
afterEach(() => { expect(networkAttempts()).toEqual([]); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it('binds the replay rows to the saved public source text', () => {
  for (const row of fixture.rows) expect(createHash('sha256').update(row.content).digest('hex')).toBe(row.sha256);
});

it.each(['E1', 'E2', 'E5', 'CROSSCYCLE'])('preserves qualifications through the complete %s request and delivery', async id => {
  h.id = id;
  const question = id === 'E2' ? { query: funding.query } : fixture.cases.find(c => c.id === id)!;
  const required = id === 'E1'
    ? ['R3,242,325,452', 'cannot account for noncompliance']
    : id === 'E2'
      ? ['R2,187,547,383', 'R1,054,778,069', 'cannot account for noncompliance']
    : id === 'E5'
      ? ['Trillian (not Regiments) paid R30.6 million', 'it appears it was Regiments, not Trillian, that did the Corporate Plan work between October and December 2015']
      : ['National and provincial government will be given more powers to intervene to provide clean water', 'maintaining and expanding subsidised basic services'];
  h.answer = required.join('. ');
  const response = await POST(new NextRequest('https://offline.test/api/agent/chat', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ message: question.query }),
  }));
  const stream = await response.text();
  const events = stream.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
  expect(response.status).toBe(200);
  const evidence = h.input.split('KNOWLEDGE BASE EVIDENCE:')[1]?.split('<<<OPENPULSE_UNTRUSTED_CONTEXT:')[0] ?? '';
  for (const clause of required) expect(evidence).toContain(clause);
  expect(h.input).not.toContain('CURRENT ARTICLES (');
  expect(events.filter(e => e.type === 'done')).toHaveLength(1);
  expect(events.filter(e => e.type === 'text').map(e => e.text).join('')).toBe(h.answer);
});
