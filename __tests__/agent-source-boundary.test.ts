import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { installNetworkTrap, makeSupabase, networkAttempts, type Corpus, type SynthArticle, type Ev } from './agent-eval/harness';

// ---------------------------------------------------------------------------
// SOURCE BOUNDARIES AT THE PROVIDER REQUEST, through the real chat route.
//
// Each case below reproduces a path by which material that is not a source
// statement reached the answer model looking like one: a headline with no
// passage, a feed teaser that stops mid-report, an unlabelled derived signal,
// and an earlier answer sent in the same channel as the current request. The
// document-grounded path additionally lost the conversation entirely, and a
// long conversation could keep its oldest turns while the current question's
// passages were shed.
//
// These tests capture the exact system and user strings handed to the
// provider. Retrieval, evidence assembly, the session reader, the profile
// loader and the route's budgeting are real; auth, the usage lease, search,
// writes and the provider are stubbed. Nothing here evaluates a generated
// answer: a correct request is necessary for a grounded answer, not proof of
// one.
// ---------------------------------------------------------------------------

const h = vi.hoisted(() => ({
  client: null as unknown,
  sessions: new Map<string, Array<{ role: string; content: string }>>(),
  preferences: new Map<string, Record<string, unknown>>(),
  sessionReads: [] as Array<Record<string, string>>,
  chunks: [] as Array<{ content: string; source: string }>,
  inputs: [] as Array<{ system: string; user: string }>,
}));
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => h.client }));
vi.mock('@/lib/auth/get-client', () => ({
  // The route derives the tenant from auth, never from the request body.
  getCurrentClientOrThrow: async () => ({ id: 'client-1', userId: 'user-1', plan: 'tier2' }),
  handleAuthError: () => new Response('Unauthorized', { status: 401 }),
}));
vi.mock('@/lib/redis/paid-usage-guard', () => ({
  acquirePaidUsage: async () => ({ ok: true, token: 'offline' }),
  releasePaidUsage: async () => {},
}));
vi.mock('@/lib/knowledge/search', async (original) => ({
  ...await original<typeof import('@/lib/knowledge/search')>(),
  searchKnowledgeBaseHybrid: async (_q: string, limit: number) => ({
    results: h.chunks.slice(0, limit).map((c) => ({ content: c.content, source: c.source, source_type: 'manifesto', section: undefined })),
    sources: [...new Set(h.chunks.map((c) => c.source))],
    vectorAttempted: false, keywordFallbackUsed: true, sourceTitleFallbackUsed: false,
  }),
  searchPmgContent: async () => [],
}));
vi.mock('@/lib/knowledge/extract-keywords', () => ({ extractKeywords: async (q: string) => q }));
vi.mock('@/lib/ai/agent-context', async (original) => ({
  ...await original<typeof import('@/lib/ai/agent-context')>(),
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
import { MAX_HISTORY_ENTRIES, MAX_HISTORY_TOTAL_CHARS, MAX_MESSAGE_CHARS } from '@/lib/ai/agent-request';

const NOW = Date.parse('2026-05-20T09:00:00Z');
const hoursAgo = (n: number) => new Date(NOW - n * 3_600_000).toISOString();
const QUESTION = 'What local government issues are being reported in Gauteng today?';

function article(o: Partial<SynthArticle> & { id: string; title: string }): SynthArticle {
  return {
    ev: o.id as Ev, summary: null, content: null, source_name: 'Metro Wire', platform: 'rss',
    published_at: hoursAgo(2), created_at: hoursAgo(2), url: `https://wire.example/${o.id}`,
    province_tags: ['gauteng'], issue_categories: [], dominant_themes: [], entity_mentions: [],
    ...o,
  } as SynthArticle;
}

const COUNCIL = article({
  id: 'council-repairs', title: 'Johannesburg council approves Gauteng water repairs',
  content: 'The City of Johannesburg council approved emergency water repairs in Soweto on Tuesday. The repairs will take six weeks, the council said.',
});
const TEASER_TEXT = 'A resident of Orange Grove in Johannesburg, Gauteng, says she has complained for three years about the sewer ...';
const TEASER = article({
  id: 'orange-grove', title: 'Orange Grove sewer spillage unresolved after three years',
  source_name: 'Community Wire', content: TEASER_TEXT, published_at: hoursAgo(3), created_at: hoursAgo(3),
});
const HEADLINE_ONLY = article({
  id: 'gauteng-metro-upgrades-to-smart-water-systems', title: 'Gauteng metro upgrades to smart water systems to track usage better',
  source_name: 'Headline Wire', content: null, summary: null, published_at: hoursAgo(4), created_at: hoursAgo(4),
});

/** The real harness, plus the two tenant tables the route reads directly. Both
 *  are keyed by the client id the READER passes, so a read scoped to the wrong
 *  tenant returns nothing, exactly as the unique key does in production. */
function database(corpus: Partial<Corpus> = {}) {
  const { client } = makeSupabase({ articles: [COUNCIL, TEASER, HEADLINE_ONLY], entities: [], ...corpus } as Corpus);
  h.client = {
    ...client,
    from(table: string) {
      if (table === 'agent_sessions') {
        const filters: Record<string, string> = {};
        const query = {
          select: () => query,
          eq: (key: string, value: string) => { filters[key] = value; return query; },
          abortSignal: () => query,
          maybeSingle: async () => {
            h.sessionReads.push({ ...filters });
            const messages = h.sessions.get(`${filters.client_id}|${filters.session_id}`);
            return { data: messages ? { messages: structuredClone(messages) } : null, error: null };
          },
        };
        return query;
      }
      if (table === 'client_preferences') {
        let clientId = '';
        const query = {
          select: () => query,
          eq: (_key: string, value: string) => { clientId = value; return query; },
          single: async () => ({ data: h.preferences.get(clientId) ?? null, error: null }),
        };
        return query;
      }
      return client.from(table);
    },
  };
}

beforeEach(() => {
  installNetworkTrap();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  for (const method of ['log', 'warn', 'error', 'info'] as const) vi.spyOn(console, method).mockImplementation(() => {});
  h.sessions.clear(); h.preferences.clear(); h.sessionReads = []; h.chunks = []; h.inputs = [];
  database();
});
afterEach(() => {
  expect(networkAttempts()).toEqual([]);
  vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks();
});

async function ask(message: string, extra: Record<string, unknown> = {}) {
  h.inputs = [];
  const res = await POST(new NextRequest('https://app.test/api/agent/chat', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ message, request_type: 'query', ...extra }),
  }));
  await res.text();
  expect(res.status).toBe(200);
  expect(h.inputs).toHaveLength(1);
  const input = h.inputs[0]!;
  expect(Math.ceil(input.system.length / 4) + Math.ceil(input.user.length / 4)).toBeLessThanOrEqual(FINAL_INPUT_TOKEN_BUDGET);
  return input;
}

const excerpts = (system: string) => system.split('\n').filter((l) => l.startsWith('  excerpt: "'));
const section = (system: string, heading: string) => {
  // Anchored on the heading LINE: the rules text also names these sections.
  const start = system.indexOf(`\n${heading}`) + 1;
  expect(start).toBeGreaterThan(0);
  const rest = system.slice(start);
  const next = rest.slice(heading.length).search(/\n\n[A-Z][A-Z ()]+[(:]/);
  return next === -1 ? rest : rest.slice(0, heading.length + next);
};

describe('a record with no passage is an identifier, not a headline to report', () => {
  it('does not deliver its headline or slug on a reporting question', async () => {
    const { system } = await ask(QUESTION);
    const without = section(system, 'RETRIEVED WITHOUT PASSAGE');
    expect(without).toMatch(/\(1 current, 0 historical/);
    expect(without).toContain('source_name: Headline Wire');
    expect(without).toContain(`date: ${HEADLINE_ONLY.published_at}`);
    expect(system).not.toContain('smart water systems');
    expect(system).not.toContain(HEADLINE_ONLY.url);
    // Reportable evidence is untouched.
    expect(system).toContain('approved emergency water repairs in Soweto');
    expect(system).toContain('url: https://wire.example/council-repairs');
  });

  it('still lists it by headline when the request asks which sources were retrieved', async () => {
    const { system } = await ask('Which sources reported on Gauteng local government today?');
    const without = section(system, 'RETRIEVED WITHOUT PASSAGE');
    expect(without).toContain(`title: "${HEADLINE_ONLY.title}"`);
    expect(without).toContain(`url: ${HEADLINE_ONLY.url}`);
  });
});

describe('a feed teaser is marked where the stored text stops', () => {
  it('marks the teaser, and only the teaser', async () => {
    const { system } = await ask(QUESTION);
    const lines = excerpts(system);
    const teaser = lines.find((l) => l.includes('Orange Grove'));
    const council = lines.find((l) => l.includes('Soweto'));
    expect(teaser).toBeDefined();
    expect(council).toBeDefined();
    expect(teaser).toMatch(/\[feed teaser: the stored text stops here\]$/);
    expect(council).not.toContain('feed teaser');
  });
});

describe('derived watchlist signals are labelled as annotations', () => {
  it('labels watchlist narratives and top sources as derived', async () => {
    database({
      articles: [
        { ...COUNCIL, entity_mentions: [{ entity_id: 'ent-anc', entity_name: 'ANC', sentiment_score: -0.4 }] } as SynthArticle,
        TEASER, HEADLINE_ONLY,
      ],
      entities: [{ id: 'ent-anc', name: 'ANC' }],
      watchlist: [{ entity_id: 'ent-anc', name: 'ANC' }],
      narratives: [{ entity_id: 'ent-anc', detected_at: hoursAgo(1), shift_type: 'spike_negative', narrative_tag: 'negative volume spike (3 vs 0 articles)', sample_article_ids: [COUNCIL.id] }],
    });
    const { system } = await ask(QUESTION);
    const watchlist = section(system, 'WATCHLIST (');
    expect(watchlist).toContain('derived_narratives: negative volume spike (3 vs 0 articles)');
    expect(watchlist).toContain('derived_top_sources: Metro Wire');
    expect(watchlist).not.toMatch(/[,:] narratives: /);
  });
});

function priorBlock(user: string, current: string) {
  const begin = /<<<OPENPULSE_UNTRUSTED_CONTEXT:PRIOR_CONVERSATION:[0-9a-f-]{36}:BEGIN>>>/.exec(user);
  const end = /<<<OPENPULSE_UNTRUSTED_CONTEXT:PRIOR_CONVERSATION:[0-9a-f-]{36}:END>>>/.exec(user);
  expect(begin).not.toBeNull();
  expect(end).not.toBeNull();
  expect(user.endsWith(`CURRENT REQUEST:\nuser: ${current}`)).toBe(true);
  return { inside: user.slice(begin!.index, end!.index), after: user.slice(end!.index) };
}

describe('earlier turns are reference material, sent apart from the current request', () => {
  const PRIOR_Q = QUESTION;
  const PRIOR_A = 'Johannesburg approved water repairs [Metro Wire, 2026-05-20].';
  const FOLLOW = "What more does today's reporting say about that first issue in Gauteng?";

  it('wraps server-loaded history, read for the authenticated tenant only', async () => {
    h.sessions.set('client-1|s-1', [{ role: 'user', content: PRIOR_Q }, { role: 'assistant', content: PRIOR_A }]);
    const { user, system } = await ask(FOLLOW, { session_id: 's-1' });
    expect(h.sessionReads).toEqual([{ client_id: 'client-1', session_id: 's-1' }]);
    const { inside, after } = priorBlock(user, FOLLOW);
    expect(inside).toContain(`assistant: ${PRIOR_A}`);
    expect(after).not.toContain(PRIOR_A);
    expect(system).toContain('PRIOR CONVERSATION block');
  });

  it('wraps browser-supplied history the same way without reading storage', async () => {
    const { user } = await ask(FOLLOW, { conversation_history: [{ role: 'assistant', content: PRIOR_A }] });
    expect(h.sessionReads).toEqual([]);
    const { inside } = priorBlock(user, FOLLOW);
    expect(inside).toContain(`assistant: ${PRIOR_A}`);
  });

  it("never loads another tenant's row for the same session id", async () => {
    h.sessions.set('client-2|shared', [{ role: 'assistant', content: 'Another client’s private answer.' }]);
    const { user } = await ask(FOLLOW, { session_id: 'shared' });
    expect(h.sessionReads).toEqual([{ client_id: 'client-1', session_id: 'shared' }]);
    expect(user).toBe(`user: ${FOLLOW}`);
  });

  it('leaves a single-turn request unchanged', async () => {
    const { user } = await ask(QUESTION);
    expect(user).toBe(`user: ${QUESTION}`);
  });
});

describe('document-grounded follow-ups keep the conversation', () => {
  const DOC_Q = 'What does the DA 2024 election manifesto say about that housing plan?';
  const PRIOR_A = 'The DA manifesto proposes title deeds for RDP homes.';
  const CHUNK = 'The DA will transfer full title deeds to beneficiaries of state-subsidised housing within five years.';

  function documentEvidence() {
    h.chunks = Array.from({ length: 6 }, (_, i) => ({ source: 'DA 2024 Election Manifesto', content: `${CHUNK} Section ${i + 1}.` }));
  }
  function assertDocumentPath(system: string) {
    expect(system).toContain("OpenPulse's document-grounded intelligence analyst");
    expect(system).toContain('KNOWLEDGE BASE EVIDENCE');
    expect(system).toContain(CHUNK);
    expect(system).not.toContain('CURRENT ARTICLES (');
    expect(system).toContain('Answer only from KNOWLEDGE BASE EVIDENCE');
    expect(system).toContain('PRIOR CONVERSATION block');
  }

  it('sends server-loaded history on the document path', async () => {
    documentEvidence();
    h.sessions.set('client-1|doc', [{ role: 'user', content: 'What does the DA say about housing?' }, { role: 'assistant', content: PRIOR_A }]);
    const { system, user } = await ask(DOC_Q, { session_id: 'doc' });
    assertDocumentPath(system);
    expect(h.sessionReads).toEqual([{ client_id: 'client-1', session_id: 'doc' }]);
    expect(priorBlock(user, DOC_Q).inside).toContain(`assistant: ${PRIOR_A}`);
  });

  it('sends browser-supplied history on the document path', async () => {
    documentEvidence();
    const { system, user } = await ask(DOC_Q, { conversation_history: [{ role: 'assistant', content: PRIOR_A }] });
    assertDocumentPath(system);
    expect(h.sessionReads).toEqual([]);
    expect(priorBlock(user, DOC_Q).inside).toContain(`assistant: ${PRIOR_A}`);
  });

  it('sheds the oldest turns, never the document evidence, at the largest supported history', async () => {
    documentEvidence();
    const stored = Array.from({ length: 20 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `${i % 2 === 0 ? 'Q' : 'A'}${i}: `.padEnd(i % 2 === 0 ? MAX_MESSAGE_CHARS : 2_000, 'd'),
    }));
    h.sessions.set('client-1|doc-big', stored);
    const browser = Array.from({ length: MAX_HISTORY_ENTRIES }, (_, i) => ({
      role: 'user', content: `B${i}: `.padEnd(Math.floor(MAX_HISTORY_TOTAL_CHARS / MAX_HISTORY_ENTRIES), 'b'),
    }));
    h.preferences.set('client-1', { preferred_entities: ['DA'], frequently_queried_topics: Array.from({ length: 400 }, (_, i) => `topic ${i}`) });
    const { system, user } = await ask(DOC_Q, { session_id: 'doc-big', conversation_history: browser });
    assertDocumentPath(system);
    expect(user).not.toContain('Q0: ');
    expect(user).toContain(`B${MAX_HISTORY_ENTRIES - 1}: `);
    expect(user.endsWith(`CURRENT REQUEST:\nuser: ${DOC_Q}`)).toBe(true);
  });
});

describe('conversation history cannot displace the current question\'s evidence', () => {
  const LONG = (i: number) => article({
    id: `long-${i}`, title: `Gauteng municipal campaign report ${i}`,
    content: `Gauteng residents in ward ${i} told councillors that refuse collection stopped. ${'The council said crews would return next week and residents should keep bins inside. '.repeat(20)}`,
    published_at: hoursAgo(1 + i), created_at: hoursAgo(1 + i),
  });
  const SHORT = (i: number) => article({
    id: `short-${i}`, title: `Gauteng short teaser ${i}`,
    content: `A Gauteng resident says the sewer has leaked for weeks ${i} ...`,
    published_at: hoursAgo(3 + i), created_at: hoursAgo(3 + i),
  });
  const BODYLESS = (i: number) => article({
    id: `bodyless-${i}`, title: `Gauteng headline only ${i}`, content: null,
    published_at: hoursAgo(5 + i), created_at: hoursAgo(5 + i),
  });
  /** The largest stored session: ten exchanges at the message and saved-answer limits. */
  const maxStoredSession = () => Array.from({ length: 20 }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    content: `turn-${i}: `.padEnd(i % 2 === 0 ? MAX_MESSAGE_CHARS : 2_000, 't'),
  }));

  beforeEach(() => {
    database({ articles: [LONG(0), LONG(1), SHORT(0), SHORT(1), BODYLESS(0), BODYLESS(1), BODYLESS(2), BODYLESS(3)] });
  });

  it('renders the same passages at every conversation size across the ceiling', async () => {
    // Whole turns are shed in fixed steps, so whether a conversation fits only
    // by costing the question its passages depends on exactly where the
    // ceiling falls. One size can pass by arithmetic; a fine sweep of one
    // browser turn on top of the largest stored session crosses every window.
    const bare = excerpts((await ask(QUESTION)).system);
    expect(bare).toHaveLength(4);
    h.sessions.set('client-1|max', maxStoredSession());
    for (let len = 0; len <= MAX_MESSAGE_CHARS; len += 125) {
      const browser = len === 0 ? {} : { conversation_history: [{ role: 'user', content: `browser-turn: `.padEnd(len, 'x') }] };
      const withHistory = await ask(QUESTION, { session_id: 'max', ...browser });
      expect(excerpts(withHistory.system), `${len} extra characters of conversation`).toEqual(bare);
      expect(withHistory.user.endsWith(`CURRENT REQUEST:\nuser: ${QUESTION}`)).toBe(true);
    }
  });

  it('sheds the oldest stored turns first and keeps the newest that fit', async () => {
    h.sessions.set('client-1|max', maxStoredSession());
    const withHistory = await ask(QUESTION, { session_id: 'max' });
    expect(withHistory.user).not.toContain('turn-0: ');
    expect(withHistory.user).toContain('turn-19: ');
  });
});

describe('a derived proxy candidate cannot carry a headline that has no passage', () => {
  function riskCorpus() {
    const negative = [{ entity_id: 'ent-anc', entity_name: 'ANC', sentiment_score: -0.6 }];
    database({
      articles: [
        { ...COUNCIL, entity_mentions: negative } as SynthArticle,
        { ...HEADLINE_ONLY, entity_mentions: negative } as SynthArticle,
      ],
      entities: [{ id: 'ent-anc', name: 'ANC' }],
    });
  }
  const proxyLines = (system: string) => system.split('\n').filter((l) => l.startsWith('- entity_name: ANC; signal_type: negative_sentiment_entity_mention'));

  it('withholds the headline in the candidate built from the body-less article only', async () => {
    riskCorpus();
    const { system } = await ask('Which entity has the highest risk score today?');
    const lines = proxyLines(system);
    expect(lines).toHaveLength(2);
    expect(lines.some((l) => l.includes(`"${COUNCIL.title}"`))).toBe(true);
    expect(lines.some((l) => l.includes('[Headline Wire, ') && l.includes('headline withheld (no passage reached this request)'))).toBe(true);
    expect(system).not.toContain('smart water systems');
    expect(lines.every((l) => l.includes('[DERIVED'))).toBe(true);
  });

  it('shows it when the request asks for the sources behind the risk read', async () => {
    riskCorpus();
    const { system } = await ask('Which sources support the highest risk score today?');
    expect(proxyLines(system).some((l) => l.includes(`"${HEADLINE_ONLY.title}"`))).toBe(true);
  });
});
