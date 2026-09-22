import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { installNetworkTrap, makeSupabase, networkAttempts, type SynthArticle, type Ev } from './agent-eval/harness';

const h = vi.hoisted(() => ({
  client: null as unknown,
  history: [] as Array<{ role: string; content: string }>,
  reads: [] as Array<Record<string, string>>,
  inputs: [] as Array<{ system: string; user: string }>,
}));
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => h.client }));
vi.mock('@/lib/auth/get-client', () => ({
  getCurrentClientOrThrow: async () => ({ id: 'client-1', userId: 'user-1', plan: 'tier2' }),
  handleAuthError: () => new Response('Unauthorized', { status: 401 }),
}));
vi.mock('@/lib/redis/paid-usage-guard', () => ({
  acquirePaidUsage: async () => ({ ok: true, token: 'offline' }),
  releasePaidUsage: async () => {},
}));
vi.mock('@/lib/knowledge/search', async (original) => ({
  ...await original<typeof import('@/lib/knowledge/search')>(),
  searchKnowledgeBaseHybrid: async () => ({ results: [], sources: [], vectorAttempted: false,
    keywordFallbackUsed: false, sourceTitleFallbackUsed: false }),
  searchPmgContent: async () => [],
}));
vi.mock('@/lib/knowledge/extract-keywords', () => ({ extractKeywords: async (q: string) => q }));
vi.mock('@/lib/ai/agent-context', async (original) => ({
  ...await original<typeof import('@/lib/ai/agent-context')>(),
  // Retrieval and session reads stay real; writes are outside this contract.
  appendAgentSession: async () => ({ ok: true, duplicate: false }),
  updateClientPreferences: async () => {},
}));
vi.mock('@/lib/ai/agent-data-lifecycle', () => ({ persistGroundedMemories: async () => {} }));
vi.mock('@/lib/ai/pulse-provider', () => ({
  generatePulseAnswer: async (system: string, user: string) => {
    h.inputs.push({ system, user });
    return { text: 'Stub.', model: 'offline', tokensUsed: 1 };
  },
}));

import { POST } from '@/app/api/agent/chat/route';
import { FINAL_INPUT_TOKEN_BUDGET } from '@/lib/ai/agent-prompt';

const PASSAGE = 'A councillor said the Gauteng municipality should repair leaking pipes. She asked for a two-year mandate.';
const QUESTION = 'What municipal issues are being reported in Gauteng today?';
const PRIOR = 'The councillor requested a two-year mandate for water repairs.';
const FOLLOWUP = "What more does today's reporting say about that first issue in Gauteng?";
const article: SynthArticle = {
  id: 'water-repair', ev: 'water-repair' as Ev, title: 'Gauteng municipal water repairs',
  content: PASSAGE, summary: null, source_name: 'Example Wire', platform: 'rss',
  published_at: '2026-05-20T08:00:00Z', created_at: '2026-05-20T08:00:00Z',
  url: 'https://news.example/water', province_tags: ['gauteng'],
  issue_categories: [], dominant_themes: [], entity_mentions: [],
};

function database(articles = [article]) {
  const { client } = makeSupabase({ articles, entities: [] });
  h.client = {
    ...client,
    from(table: string) {
      if (table !== 'agent_sessions') return client.from(table);
      const filters: Record<string, string> = {};
      const query = {
        select: () => query,
        eq: (key: string, value: string) => { filters[key] = value; return query; },
        abortSignal: () => query,
        maybeSingle: async () => {
          h.reads.push({ ...filters });
          return { data: { messages: structuredClone(h.history) }, error: null };
        },
      };
      return query;
    },
  };
}

beforeEach(() => {
  installNetworkTrap();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-05-20T09:00:00Z'));
  for (const method of ['log', 'warn', 'error', 'info'] as const) vi.spyOn(console, method).mockImplementation(() => {});
  h.history = []; h.reads = []; h.inputs = [];
  database();
});
afterEach(() => {
  expect(networkAttempts()).toEqual([]);
  vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks();
});

async function ask(message: string, extra: Record<string, unknown> = {}) {
  const res = await POST(new NextRequest('https://app.test/api/agent/chat', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ message, request_type: 'query', ...extra }),
  }));
  await res.text();
  expect(res.status).toBe(200);
  expect(h.inputs).toHaveLength(1);
  const input = h.inputs[0]!;
  expect(Math.ceil(input.system.length / 4) + Math.ceil(input.user.length / 4))
    .toBeLessThanOrEqual(FINAL_INPUT_TOKEN_BUDGET);
  return input;
}

/** Earlier turns inside a nonce-bounded reference block; the current request after it, last. */
function transcript(prior: string, current: string): RegExp {
  const esc = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const nonce = '([0-9a-f-]{36})';
  return new RegExp(
    '^PRIOR CONVERSATION \\(reference only: it resolves what the current request refers to and is not evidence\\):\\n\\n'
    + `<<<OPENPULSE_UNTRUSTED_CONTEXT:PRIOR_CONVERSATION:${nonce}:BEGIN>>>\\n${esc(prior)}\\n`
    + '<<<OPENPULSE_UNTRUSTED_CONTEXT:PRIOR_CONVERSATION:\\1:END>>>'
    + `\\n\\nCURRENT REQUEST:\\nuser: ${esc(current)}$`,
  );
}

function evidence(system: string) {
  expect(system).toContain(`excerpt: "${PASSAGE}"`);
  expect(system).toContain('source_name: Example Wire');
  expect(system).toContain('date: 2026-05-20T08:00:00Z');
  expect(system).toContain('url: https://news.example/water');
}

function contract(system: string) {
  expect(system).not.toContain('Never say "I cannot determine"');
  expect(system).not.toContain('Never end with disclaimers');
  expect(system).not.toContain('You speak with authority');
  expect(system).not.toContain('confident intelligence analyst');
  expect(system).toContain('Only give analysis when requested');
  expect(system).toContain('When asked for analysis about an entity');
  expect(system).toContain('Missing current support does not make an earlier claim false');
  expect(system).toContain('gets the reporting and nothing else');
}

it.each([QUESTION, 'What was reported about the councillor in Gauteng today?'])('scopes the complete reporting contract: %s', async (q) => {
  const input = await ask(q);
  expect(input.user).toBe(`user: ${q}`);
  contract(input.system); evidence(input.system);
});

it('loads the follow-up reference from storage, not client-supplied history', async () => {
  h.history = [{ role: 'user', content: QUESTION }, { role: 'assistant', content: PRIOR }];
  const input = await ask(FOLLOWUP, { session_id: 'stored-session' });
  expect(h.reads).toEqual([{ client_id: 'client-1', session_id: 'stored-session' }]);
  expect(input.user).toMatch(transcript(`user: ${QUESTION}\nassistant: ${PRIOR}`, FOLLOWUP));
  contract(input.system); evidence(input.system);
});

it('keeps browser-supplied history distinct from a stored-session read', async () => {
  const input = await ask(FOLLOWUP, { conversation_history: [{ role: 'assistant', content: PRIOR }] });
  expect(h.reads).toEqual([]);
  expect(input.user).toMatch(transcript(`assistant: ${PRIOR}`, FOLLOWUP));
  contract(input.system);
});

it('does not equate missing current evidence with a false prior claim', async () => {
  database([]);
  h.history = [{ role: 'user', content: QUESTION }, { role: 'assistant', content: PRIOR }];
  const input = await ask(FOLLOWUP, { session_id: 'stored-session' });
  expect(input.user).toContain(PRIOR);
  expect(input.system).not.toContain(`excerpt: "${PASSAGE}"`);
  contract(input.system);
  expect(input.system).toContain('Correct only errors demonstrated by rendered evidence and relevant to this request');
});

it.each([
  ['Analyse the Gauteng municipal water issue', 'query', 'label supported inferences as analysis'],
  ['Which entity has the highest risk score today?', 'query', 'PROXY RISK READ, NOT A FORMAL RISK SCORE'],
  ['Give me my morning brief', 'query', 'RECOMMENDED ACTIONS'],
  ['Give me the weekly summary', 'weekly_summary', 'WEEKLY INTELLIGENCE DIGEST'],
])('retains the requested workflow: %s', async (q, type, marker) => {
  const input = await ask(q, { request_type: type });
  expect(input.system).toContain(marker);
  contract(input.system); evidence(input.system);
});
