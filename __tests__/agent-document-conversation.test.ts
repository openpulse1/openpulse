import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { installNetworkTrap, makeSupabase, networkAttempts } from './agent-eval/harness';
import paymentFixture from './fixtures/contract-payment-source.json';
import { captureAgentRequest } from '@/lib/ai/agent-capture';

const h = vi.hoisted(() => ({
  db: null as unknown,
  sessions: new Map<string, Array<{ role: string; content: string }>>(),
  searches: [] as Array<{ query: string; options: unknown }>,
  inputs: [] as Array<{ system: string; user: string }>,
  pmg: vi.fn(),
  documents: [] as Array<{ source_title: string; document_type: string }>,
  emptySearch: false,
  metadataFailure: false,
  tables: [] as string[],
  answer: 'A bounded test answer.',
  stream: '',
  longManifesto: false,
  paymentSource: false,
}));
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => h.db }));
vi.mock('@/lib/auth/get-client', () => ({
  getCurrentClientOrThrow: async () => ({ id: 'tenant-a', userId: 'user-a', plan: 'tier2' }),
  handleAuthError: () => new Response('denied', { status: 401 }),
}));
vi.mock('@/lib/redis/paid-usage-guard', () => ({
  acquirePaidUsage: async () => ({ ok: true, token: 'offline' }), releasePaidUsage: async () => {},
}));
vi.mock('@/lib/knowledge/search', async original => ({
  ...await original<typeof import('@/lib/knowledge/search')>(),
  searchKnowledgeBaseHybrid: async (query: string, _limit: number, _keywords: string, options?: unknown) => {
    h.searches.push({ query, options });
    if (h.paymentSource) {
      const results = paymentFixture.delivery.chunks.map(c => ({ id: c.chunk_id, source: c.document_name,
        source_type: 'report', content: c.text, chunk_index: c.chunk_index, similarity: 0.8, retrieval_method: 'source_title' }));
      return { results, sources: [results[0].source], vectorAttempted: false, keywordFallbackUsed: false, sourceTitleFallbackUsed: true };
    }
    const year = query.includes('2026') ? '2026' : '2024';
    const available = ['ACDP', 'ANC', 'ActionSA', 'BOSA', 'DA', 'EFF', 'FF Plus', 'IFP', 'UDM'];
    const named = available.filter(p => new RegExp(`\\b${p === 'ActionSA' ? 'Action\\s*SA' : p.replace(/ /g, '\\s*')}\\b`, 'i').test(query));
    const parties = h.emptySearch ? [] : named.length ? named : available;
    const results = parties.map(p => ({
      id: `${p}-${year}`, source: year === '2026' ? `${p} 2026 Local Government Elections Manifesto` : `${p} 2024 Election Manifesto`,
      source_type: 'manifesto', content: h.longManifesto
        ? 'General municipal housing commitments. '.repeat(40) + 'BOSA in Cape Town: the city target is 10,000 affordable housing opportunities a year.'
        : `${p} ${year} proposes verified water commitments.`,
      chunk_index: 1, similarity: 0.8, retrieval_method: 'source_title',
    }));
    return { results, sources: results.map(r => r.source), vectorAttempted: true, keywordFallbackUsed: false, sourceTitleFallbackUsed: true };
  },
  searchPmgContent: h.pmg,
}));
vi.mock('@/lib/knowledge/extract-keywords', () => ({ extractKeywords: async (q: string) => q }));
vi.mock('@/lib/ai/agent-context', async original => ({
  ...await original<typeof import('@/lib/ai/agent-context')>(),
  appendAgentSession: async (tenant: string, session: string, exchange: Array<{ role: string; content: string }>) => {
    const key = `${tenant}|${session}`;
    h.sessions.set(key, [...h.sessions.get(key) ?? [], ...exchange]);
    return { ok: true, stored: 2, created: false, duplicate: false };
  },
  updateClientPreferences: async () => {},
}));
vi.mock('@/lib/ai/agent-data-lifecycle', () => ({ persistGroundedMemories: async () => {} }));
vi.mock('@/lib/ai/pulse-provider', () => ({ generatePulseAnswer: async (system: string, user: string) => {
  h.inputs.push({ system, user });
  return { text: h.answer, model: 'offline', tokensUsed: 1 };
} }));
import { POST } from '@/app/api/agent/chat/route';

beforeEach(() => {
  installNetworkTrap();
  h.sessions.clear(); h.searches = []; h.inputs = [];
  h.documents = []; h.emptySearch = false; h.metadataFailure = false; h.tables = [];
  h.answer = 'A bounded test answer.'; h.stream = '';
  h.longManifesto = false;
  h.paymentSource = false;
  h.pmg.mockReset().mockResolvedValue([{ title: 'UNREQUESTED PMG', body: 'Parliamentary commentary.', content_type: 'committee',
    committee_name: null, published_at: '2026-09-30', source_url: null, source_attribution: 'PMG' }]);
  for (const name of ['log', 'warn', 'error', 'info'] as const) vi.spyOn(console, name).mockImplementation(() => {});
  const { client } = makeSupabase({ articles: [], entities: [] });
  h.db = { ...client, from(table: string) {
    h.tables.push(table);
    if (table === 'knowledge_chunks') {
      const q = { select: () => q, eq: () => q, order: () => q, range: () => q,
        abortSignal: async () => ({ data: h.documents, error: h.metadataFailure ? new Error('offline failure') : null }) };
      return q;
    }
    if (table === 'agent_sessions') {
      const filters: Record<string, string> = {};
      const q = { select: () => q, eq: (k: string, v: string) => { filters[k] = v; return q; }, abortSignal: () => q,
        maybeSingle: async () => ({ data: { messages: h.sessions.get(`${filters.client_id}|${filters.session_id}`) ?? [] }, error: null }) };
      return q;
    }
    return client.from(table);
  } };
});

it('answers the reviewed contract-payment question from exact delivered source text without generation', async () => {
  h.paymentSource = true;
  const capture = await captureAgentRequest(() => ask(paymentFixture.query));
  expect(h.inputs).toHaveLength(0);
  const quotation = capture.events.find(event => event.stage === 'source-quotation-answer')?.data as {
    answer: string; amount: string; quote: string; chunk_id: string; start: number; end: number;
  };
  expect(quotation?.amount).toBe('R595.2 million');
  expect(quotation?.quote).toContain('related payments to Trillian account for R595.2 million from these two contracts.');
  expect(h.sessions.get('tenant-a|thread')?.at(-1)?.content).toBe(quotation.answer);
  const delivered = capture.events.find(event => event.stage === 'document-delivery')?.data as typeof paymentFixture.delivery;
  const source = delivered.chunks.find(chunk => chunk.chunk_id === quotation.chunk_id)!;
  expect(source.text.slice(quotation.start, quotation.end)).toBe(quotation.quote);
  expect(capture.events.some(event => event.stage === 'generation-input' || event.stage === 'generation-output')).toBe(false);
  expect(h.stream.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)))
    .filter(event => event.type === 'done')).toHaveLength(1);
});
afterEach(() => { expect(networkAttempts()).toEqual([]); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

async function ask(message: string, browserHistory?: Array<{ role: string; content: string }>) {
  const response = await POST(new NextRequest('https://offline.test/api/agent/chat', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ message, request_type: 'query', ...(browserHistory ? { conversation_history: browserHistory } : { session_id: 'thread' }) }),
  }));
  h.stream = await response.text();
  expect(response.status).toBe(200);
  return h.inputs.at(-1)!;
}

it.each(['browser', 'stored'])('keeps the founder conversation on the current manifesto question with %s history', async mode => {
  h.documents = ['ACDP', 'ANC', 'ActionSA', 'BOSA', 'DA', 'EFF', 'FF Plus', 'IFP', 'UDM'].map(p => ({
    source_title: `${p} 2026 Local Government Elections Manifesto`, document_type: 'manifesto',
  }));
  const history: Array<{ role: string; content: string }> = [];
  const questions = [
    "How has LGE 2026's sentiment shifted in the last 7 days?",
    'compare the 2026 manifestos', 'all', 'which 2026 manifestos are available',
    'BOSA 2026 Local Government Elections Manifesto vs DA 2026 Local Government Elections Manifesto',
  ];
  for (const [index, question] of questions.entries()) {
    const before = h.inputs.length;
    const input = await ask(question, mode === 'browser' ? history : undefined);
    const text = h.stream.split('\n').filter(line => line.startsWith('data: '))
      .map(line => JSON.parse(line.slice(6))).filter(event => event.type === 'text').map(event => event.text).join('');
    history.push({ role: 'user', content: question }, { role: 'assistant', content: text });
    if (index === 1 || index === 2 || index === 4) {
      expect(h.inputs).toHaveLength(before + 1);
      expect(input.system).toContain('BOSA 2026 Local Government Elections Manifesto');
      expect(input.system).toContain('DA 2026 Local Government Elections Manifesto');
      expect(input.system).not.toContain('UNREQUESTED PMG');
      expect(input.system).not.toContain('CURRENT ARTICLES (');
      expect(h.searches.at(-1)!.query).not.toMatch(/sentiment|two things|two threads/i);
      expect(h.searches.at(-1)!.options).toMatchObject({ documentQuery: true, documentTypes: ['manifesto'] });
    }
    if (index === 2) {
      expect(h.searches.at(-1)!.query).toMatch(/2026/);
      expect(h.searches.at(-1)!.query).toMatch(/compare/);
      expect(input.system).toContain('UDM 2026 Local Government Elections Manifesto');
    }
    if (index === 3) {
      expect(h.inputs).toHaveLength(before);
      for (const doc of h.documents) expect(text).toContain(doc.source_title);
    }
    if (index === 4) expect(input.system).not.toContain('ActionSA 2026 Local Government Elections Manifesto');
  }
  expect(h.pmg).toHaveBeenCalledTimes(1);
});

it('inherits the 2026 manifesto scope into actual retrieval for a party-only follow-up', async () => {
  await ask('compare 2026 manifestos');
  const input = await ask('BOSA and action SA');
  expect(h.searches.at(-1)!.query).toMatch(/2026/);
  expect(h.searches.at(-1)!.query).toMatch(/manifesto/i);
  expect(h.searches.at(-1)!.options).toMatchObject({ documentTypes: ['manifesto'] });
  expect(input.system).toContain('BOSA 2026 Local Government Elections Manifesto');
  expect(input.system).toContain('ActionSA 2026 Local Government Elections Manifesto');
  expect(input.system).not.toContain('BOSA 2024');
  expect(input.system).not.toContain('UNREQUESTED PMG');
  expect(input.system).not.toContain('No parliamentary records retrieved.');
  expect(input.system).not.toContain('PARLIAMENTARY RECORD (PMG)');
  expect(input.system).not.toContain('CURRENT ARTICLES (');
});

it('the exact correction preserves parties and year and suppresses unrequested evidence', async () => {
  await ask('compare 2026 manifestos'); await ask('BOSA and action SA');
  const input = await ask('im talking about the manifestos , not news');
  const query = h.searches.at(-1)!.query;
  expect(query).toMatch(/2026/); expect(query).toMatch(/BOSA/i); expect(query.replace(/\s/g, '')).toMatch(/ActionSA/i);
  expect(input.system).toContain('verified water commitments');
  expect(input.system).not.toContain('CURRENT ARTICLES (');
  expect(input.system).not.toContain('UNREQUESTED PMG');
});

it('an explicit topic change keeps its own retrieval after a manifesto conversation', async () => {
  await ask('compare 2026 manifestos');
  await ask('What is inflation?');
  expect(h.searches.at(-1)!.query).toBe('What is inflation?');
});

it('preserves source edition and section qualifications through visible delivery', async () => {
  h.answer = 'Source: ActionSA 2026 Local Government Elections Manifesto (reviewed edition). Source: Constitution of the Republic of South Africa, 1996 (section 152).';
  await ask('What does ActionSA 2026 manifesto propose about water?');
  const text = h.stream.split('\n').filter(line => line.startsWith('data: '))
    .map(line => JSON.parse(line.slice(6))).filter(event => event.type === 'text').map(event => event.text).join('');
  expect(text).toContain('(reviewed edition)'); expect(text).toContain('(section 152)');
});

it('retains a single manifesto city qualification beyond the old excerpt cutoff', async () => {
  h.longManifesto = true;
  const input = await ask('What housing audit does the BOSA 2026 manifesto propose?');
  expect(input.system).toContain('BOSA in Cape Town: the city target is 10,000 affordable housing opportunities a year.');
});


it('does not query ambient news, alerts or entity registry for a document-only request', async () => {
  await ask('What does ActionSA 2026 manifesto propose about water?');
  for (const table of ['articles', 'alerts', 'entities', 'client_watchlist', 'narrative_shifts']) expect(h.tables).not.toContain(table);
  expect(h.pmg).not.toHaveBeenCalled();
});

it.each(['stored', 'absent', 'unknown'])('an empty passage search reports %s availability without generating substitute prose', async state => {
  h.emptySearch = true;
  h.documents = state === 'stored' ? [{ source_title: 'ActionSA 2026 Local Government Elections Manifesto', document_type: 'manifesto' }] : [];
  h.metadataFailure = state === 'unknown';
  await ask('What does ActionSA 2026 manifesto propose about water?');
  expect(h.inputs).toHaveLength(0);
  const answer = h.sessions.get('tenant-a|thread')!.at(-1)!.content;
  if (state === 'stored') expect(answer).toContain('contains 1 matching manifesto document');
  if (state === 'absent') expect(answer).toContain('no reviewed manifesto edition matching');
  if (state === 'unknown') expect(answer).toContain('could not verify document availability');
  expect(answer).not.toContain('Daily Maverick');
});
