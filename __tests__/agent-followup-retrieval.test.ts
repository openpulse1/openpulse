import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { installNetworkTrap, makeSupabase, networkAttempts, type Corpus, type SynthArticle, type Ev } from './agent-eval/harness';

// ---------------------------------------------------------------------------
// FOLLOW-UP REFERENCES AND RETRIEVAL, through the real chat route.
//
// A reference such as "the first issue" is resolvable only from the earlier
// turns. The route sends those turns to the answer model, so the reference can
// be resolved when the answer is written — but retrieval runs BEFORE that, from
// the current message alone. The question under test is whether the evidence
// delivered for a follow-up is the evidence the resolved question would have
// been given, compared by rendered passage id, text and provenance rather than
// by count.
//
// Retrieval, evidence assembly, the session reader and the route's budgeting
// are real; auth, the usage lease, knowledge/PMG search, writes and the
// provider are stubbed. Nothing here evaluates a generated answer.
// ---------------------------------------------------------------------------

const h = vi.hoisted(() => ({
  client: null as unknown,
  sessions: new Map<string, Array<{ role: string; content: string }>>(),
  sessionReads: [] as Array<Record<string, string>>,
  chunks: [] as Array<{ content: string; source: string }>,
  kbQueries: [] as Array<{ query: string; keywords: string | undefined }>,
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
  searchKnowledgeBaseHybrid: async (query: string, limit: number, keywords?: string) => {
    h.kbQueries.push({ query, keywords });
    return {
      results: h.chunks.slice(0, limit).map((c) => ({ content: c.content, source: c.source, source_type: 'manifesto', section: undefined })),
      sources: [...new Set(h.chunks.map((c) => c.source))],
      vectorAttempted: false, keywordFallbackUsed: true, sourceTitleFallbackUsed: false,
    };
  },
  searchPmgContent: async () => [],
}));
// The real extractor is a provider call. Returning the query unchanged is the
// extractor's own documented degraded path (simplifyQuestion), so the terms
// under test are the ones production falls back to, not an invention.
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

const NOW = Date.parse('2026-05-20T09:00:00Z');
const hoursAgo = (n: number) => new Date(NOW - n * 3_600_000).toISOString();

function article(o: Partial<SynthArticle> & { id: string; title: string }): SynthArticle {
  return {
    ev: o.id as Ev, summary: null, content: null, source_name: 'Metro Wire', platform: 'rss',
    published_at: hoursAgo(2), created_at: hoursAgo(2), url: `https://wire.example/${o.id}`,
    province_tags: [], issue_categories: [], dominant_themes: [], entity_mentions: [],
    ...o,
  } as SynthArticle;
}

/** The decisive fact exists in ONE article and nowhere else in the corpus. */
const DECISIVE = 'the repair backlog reached 118 burst mains';
const TARGET = article({
  id: 'soweto-water-repairs',
  title: 'Soweto water repairs enter a second month',
  source_name: 'The Witness',
  content: `Crews returned to Soweto on Monday. The municipality confirmed ${DECISIVE} across the ` +
    'southern reservoir zone, and said the repairs would continue into June.',
  published_at: hoursAgo(40), created_at: hoursAgo(40),
});

/** Newer, unrelated reporting: enough of it that the recency leg's cap of fifty
 *  cannot reach the target, so only a question-aware leg can surface it. */
const FILLERS = Array.from({ length: 60 }, (_, i) => article({
  id: `filler-${i}`,
  title: `National transport update ${i}`,
  source_name: 'Filler Daily',
  content: `Transport officials briefed reporters on the rail rollout ${i}. `
    + 'Commuters were told to expect schedule changes over the coming term.',
  published_at: hoursAgo(1 + i * 0.5), created_at: hoursAgo(1 + i * 0.5),
}));

function database(corpus: Partial<Corpus> = {}) {
  const { client } = makeSupabase({ articles: [TARGET, ...FILLERS], entities: [], ...corpus } as Corpus);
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
        const query = { select: () => query, eq: () => query, single: async () => ({ data: null, error: null }) };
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
  h.sessions.clear(); h.sessionReads = []; h.chunks = []; h.kbQueries = []; h.inputs = [];
  database();
});
afterEach(() => {
  expect(networkAttempts()).toEqual([]);
  vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks();
});

async function ask(message: string, extra: Record<string, unknown> = {}) {
  h.inputs = []; h.kbQueries = [];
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

/** A delivered passage, by the three things that identify it in the request:
 *  what was said, where it came from, and which record it is. Counts alone
 *  cannot tell a swapped passage from a retained one. */
type Passage = { url: string; source: string; date: string; excerpt: string };

function deliveredPassages(system: string): Passage[] {
  const lines = system.split('\n');
  const out: Passage[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (!line.startsWith('- title: ')) continue;
    const excerpt = lines[i + 1]?.startsWith('  excerpt: "') ? lines[i + 1]!.trim() : '';
    if (!excerpt) continue;
    out.push({
      url: /; url: (\S+)/.exec(line)?.[1] ?? '(none)',
      source: /source_name: ([^;]+)/.exec(line)?.[1] ?? '(none)',
      date: /date: ([^;]+)/.exec(line)?.[1] ?? '(none)',
      excerpt,
    });
  }
  return out;
}
const urlsOf = (system: string) => deliveredPassages(system).map((p) => p.url);

const RESOLVED = 'What more about the Soweto water repairs?';
const FOLLOW_UP = 'What more about the first issue?';
/** A follow-up that points and asks for no position. The checks below that
 *  are about the whole-conversation slice, and not about selection, use it:
 *  after a turn that lists nothing, "the first issue" is now asked about
 *  instead of searched for, so it can no longer carry them. */
const ORDINARY_FOLLOW_UP = 'What more about that?';
const PRIOR_Q = 'Which service delivery issues are being reported?';
const PRIOR_A = 'The first issue is the Soweto water repairs [The Witness]. The second is rail delays.';
const TARGET_URL = 'https://wire.example/soweto-water-repairs';
const priorTurns = [
  { role: 'user', content: PRIOR_Q },
  { role: 'assistant', content: PRIOR_A },
];

describe('a follow-up reference reaches retrieval, not only the answer', () => {
  it('delivers the target passage for the question the reference resolves to', async () => {
    const { system } = await ask(RESOLVED);
    const target = deliveredPassages(system).find((p) => p.url === TARGET_URL);
    expect(target).toBeDefined();
    expect(target!.excerpt).toContain(DECISIVE);
    expect(target!.source).toBe('The Witness');
    expect(target!.date).toBe(hoursAgo(40));
  });

  it('delivers the same passage, text and provenance for a stored-history follow-up', async () => {
    const resolved = deliveredPassages((await ask(RESOLVED)).system)
      .find((p) => p.url === TARGET_URL)!;

    h.sessions.set('client-1|s-1', priorTurns);
    const { system, user } = await ask(FOLLOW_UP, { session_id: 's-1' });
    expect(h.sessionReads).toEqual([{ client_id: 'client-1', session_id: 's-1' }]);

    const target = deliveredPassages(system).find((p) => p.url === TARGET_URL);
    expect(target).toBeDefined();
    // Not merely present: the same text, source and date the resolved question
    // was given. A count-only check cannot see a substituted passage.
    expect(target).toEqual(resolved);
    // The reference still travels to the model as reference material.
    expect(user).toContain(PRIOR_A);
  });

  it('delivers the same passage for a browser-history follow-up', async () => {
    const { system } = await ask(FOLLOW_UP, { conversation_history: priorTurns });
    expect(h.sessionReads).toEqual([]);
    const target = deliveredPassages(system).find((p) => p.url === TARGET_URL);
    expect(target?.excerpt).toContain(DECISIVE);
  });

  it('carries the resolved subject into the knowledge-base retrieval leg too', async () => {
    await ask(FOLLOW_UP, { conversation_history: priorTurns });
    expect(h.kbQueries).toHaveLength(1);
    expect(h.kbQueries[0]!.query).toContain('Soweto water repairs');
    expect(h.kbQueries[0]!.query).toContain(FOLLOW_UP);
  });

  it('resolves a placeholder a having-been-said verb attaches to', async () => {
    // "the issue you mentioned" is a reference; "a point of order" is a named
    // thing. The difference is the construction around the placeholder, which
    // is the only thing allowed to decide it. The verb sits mid-sentence on
    // purpose: at the end it would be carried by the selector rule below
    // instead, and this check would stop testing what it is named for.
    h.sessions.set('client-1|mentioned', priorTurns);
    const { system } = await ask('What more about the issue you mentioned to me?', { session_id: 'mentioned' });
    const target = deliveredPassages(system).find((p) => p.url === TARGET_URL);
    expect(target?.excerpt).toContain(DECISIVE);
  });

  it('resolves a selector standing where its noun would be', async () => {
    // "the first?" with the noun left out. The same word inside a named
    // subject - "the First Amendment" - is not a reference, and is covered
    // below.
    const { system } = await ask('What about the first?', { conversation_history: priorTurns });
    const target = deliveredPassages(system).find((p) => p.url === TARGET_URL);
    expect(target?.excerpt).toContain(DECISIVE);
  });

  it('resolves a follow-up that points with a pronoun and nothing else', async () => {
    // The evidence that this refers backward is the word "that". It names no
    // subject at all, so requiring a pointing word must not cost it its
    // retrieval the way it costs "What is inflation?" nothing.
    h.sessions.set('client-1|pronoun', priorTurns);
    const { system } = await ask('What about that?', { session_id: 'pronoun' });
    const target = deliveredPassages(system).find((p) => p.url === TARGET_URL);
    expect(target?.excerpt).toContain(DECISIVE);
  });

  it('retrieves nothing from the conversation when there is no conversation', async () => {
    const { system } = await ask(FOLLOW_UP);
    expect(urlsOf(system)).not.toContain(TARGET_URL);
    expect(h.kbQueries[0]!.query).toBe(FOLLOW_UP);
  });
});

describe('the conversation is searched with, never answered from', () => {
  it('never renders an earlier turn as evidence', async () => {
    h.sessions.set('client-1|s-2', priorTurns);
    const { system } = await ask(FOLLOW_UP, { session_id: 's-2' });
    // The prior answer chose what to search for. It is not in the evidence.
    expect(system).not.toContain(PRIOR_A);
    expect(system).not.toContain(PRIOR_Q);
    for (const passage of deliveredPassages(system)) {
      expect(passage.url).toMatch(/^https:\/\/wire\.example\//);
    }
  });

  it("never reads another tenant's stored session for the same session id", async () => {
    h.sessions.set('client-2|shared', [
      { role: 'assistant', content: 'Beta Rivals asked about the Soweto water repairs.' },
    ]);
    const { system, user } = await ask(FOLLOW_UP, { session_id: 'shared' });
    expect(h.sessionReads).toEqual([{ client_id: 'client-1', session_id: 'shared' }]);
    expect(user).toBe(`user: ${FOLLOW_UP}`);
    expect(system).not.toContain('Beta Rivals');
    // With no history of its own, the tenant gets the unresolved retrieval.
    expect(urlsOf(system)).not.toContain(TARGET_URL);
  });
});

describe('a document follow-up keeps the document-only restriction', () => {
  const DOC_FOLLOW_UP = 'What more does the DA manifesto say about that?';
  const CHUNK = 'The DA will transfer full title deeds to beneficiaries of state-subsidised housing within five years.';
  const DOC_HISTORY = [
    { role: 'user', content: 'What does the DA 2024 election manifesto say about housing?' },
    { role: 'assistant', content: 'The DA manifesto proposes title deeds for RDP homes.' },
  ];

  beforeEach(() => {
    h.chunks = Array.from({ length: 6 }, (_, i) => ({
      source: 'DA 2024 Election Manifesto', content: `${CHUNK} Section ${i + 1}.`,
    }));
  });

  it('answers only from the knowledge base and delivers no article passage', async () => {
    h.sessions.set('client-1|doc', DOC_HISTORY);
    const { system } = await ask(DOC_FOLLOW_UP, { session_id: 'doc' });
    expect(system).toContain("OpenPulse's document-grounded intelligence analyst");
    expect(system).toContain('Answer only from KNOWLEDGE BASE EVIDENCE');
    expect(system).toContain(CHUNK);
    expect(system).not.toContain('CURRENT ARTICLES (');
    expect(deliveredPassages(system)).toEqual([]);
  });

  it('searches the knowledge base with the resolved subject', async () => {
    h.sessions.set('client-1|doc', DOC_HISTORY);
    await ask(DOC_FOLLOW_UP, { session_id: 'doc' });
    expect(h.kbQueries[0]!.query).toContain('title deeds for RDP homes');
    expect(h.kbQueries[0]!.query).toContain('housing');
  });

  it('does not let prior turns turn a general question into a document-only one', async () => {
    // The restriction is decided from the user's own words. A manifesto
    // conversation must not silently narrow — or widen — what the next
    // question is allowed to be answered from.
    h.sessions.set('client-1|doc2', DOC_HISTORY);
    const { system } = await ask(ORDINARY_FOLLOW_UP, { session_id: 'doc2' });
    expect(system).not.toContain('Answer only from KNOWLEDGE BASE EVIDENCE');
    expect(system).toContain('CURRENT ARTICLES (');
  });
});

describe('the current question keeps its evidence under conversation pressure', () => {
  it('still delivers the target passage behind the largest supported history', async () => {
    // Ten stored exchanges at the saved-answer limit, all of them irrelevant,
    // with the turn that resolves the reference newest.
    const bulk = Array.from({ length: 18 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `turn-${i}: `.padEnd(2_000, 't'),
    }));
    h.sessions.set('client-1|max', [...bulk, ...priorTurns]);
    const { system, user } = await ask(FOLLOW_UP, { session_id: 'max' });

    expect(urlsOf(system)).toContain(TARGET_URL);
    expect(user).not.toContain('turn-0: ');           // oldest turns shed
    expect(user.endsWith(`CURRENT REQUEST:\nuser: ${FOLLOW_UP}`)).toBe(true);
  });

  it('bounds how much conversation reaches the retrieval legs', async () => {
    const huge = 'q'.repeat(4_000);
    h.sessions.set('client-1|huge', [
      { role: 'user', content: huge },
      { role: 'assistant', content: huge },
    ]);
    await ask(ORDINARY_FOLLOW_UP, { session_id: 'huge' });
    // The reference text is capped before it reaches keyword extraction and the
    // embedding leg, both of which are paid per request in production.
    expect(h.kbQueries[0]!.query.length).toBeLessThanOrEqual(600 + ORDINARY_FOLLOW_UP.length + 1);
  });

  it('keeps four joined turns inside the same allowance, separators included', async () => {
    // One oversized turn cannot test the bound: it spends the whole allowance
    // before a single separator is added. Four turns of 150 characters are
    // exactly the allowance UNJOINED, so the three spaces between them are what
    // the last turn has to fit around.
    const turns = Array.from({ length: 4 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `turn-${i}-`.padEnd(150, String.fromCharCode(97 + i)),
    }));
    h.sessions.set('client-1|joined', turns);
    await ask(ORDINARY_FOLLOW_UP, { session_id: 'joined' });

    const query = h.kbQueries[0]!.query;
    expect(query.endsWith(` ${ORDINARY_FOLLOW_UP}`)).toBe(true);
    // The conversation's share of the query, measured as it was actually built.
    const reference = query.slice(0, -(ORDINARY_FOLLOW_UP.length + 1));
    expect(reference).toHaveLength(600);
    expect(query.length).toBeLessThanOrEqual(600 + ORDINARY_FOLLOW_UP.length + 1);
    // Not by dropping turns: all four are still represented, newest first.
    for (let i = 0; i < 4; i += 1) expect(reference).toContain(`turn-${i}-`);
    expect(reference.indexOf('turn-3-')).toBeLessThan(reference.indexOf('turn-0-'));
  });

  it('sends stored history before browser history in both directions', async () => {
    h.sessions.set('client-1|order', [{ role: 'assistant', content: 'STORED-TURN about the Soweto water repairs.' }]);
    const { user } = await ask(ORDINARY_FOLLOW_UP, {
      session_id: 'order',
      conversation_history: [{ role: 'assistant', content: 'BROWSER-TURN about rail delays.' }],
    });
    expect(user.indexOf('STORED-TURN')).toBeGreaterThan(-1);
    expect(user.indexOf('STORED-TURN')).toBeLessThan(user.indexOf('BROWSER-TURN'));
    // Retrieval reads the conversation newest-first, so the browser turn leads.
    expect(h.kbQueries[0]!.query.indexOf('BROWSER-TURN'))
      .toBeLessThan(h.kbQueries[0]!.query.indexOf('STORED-TURN'));
  });
});

describe('a self-contained question retrieves exactly as it did before', () => {
  const SELF_CONTAINED = 'What is the latest national transport update?';
  const UNRELATED_HISTORY = [
    { role: 'user', content: 'What about the Soweto water repairs?' },
    { role: 'assistant', content: 'Crews returned to Soweto and the municipality confirmed a backlog.' },
  ];

  it('delivers byte-identical passages with and without prior conversation', async () => {
    const alone = deliveredPassages((await ask(SELF_CONTAINED)).system);
    expect(alone.length).toBeGreaterThan(0);

    h.sessions.set('client-1|s-3', UNRELATED_HISTORY);
    const withHistory = deliveredPassages(
      (await ask(SELF_CONTAINED, { session_id: 's-3' })).system);

    expect(withHistory).toEqual(alone);
    // And the conversation did not pull its own subject into retrieval.
    expect(withHistory.map((p) => p.url)).not.toContain(TARGET_URL);
  });

  it('sends the question alone to the knowledge-base leg', async () => {
    h.sessions.set('client-1|s-4', UNRELATED_HISTORY);
    await ask(SELF_CONTAINED, { session_id: 's-4' });
    expect(h.kbQueries[0]!.query).toBe(SELF_CONTAINED);
  });

  it('keeps its own retrieval when a question points and still names its subjects', async () => {
    // "that" is evidence of a reference; four subjects of its own are evidence
    // the question can be searched for exactly as it stands. Both tests have to
    // pass before the conversation is used, and the stored history here is
    // about the very repairs this question asks after — so if the subject count
    // stopped being consulted, this query would visibly stop being its own.
    const POINTS_AND_NAMES = 'Which municipality confirmed that repair backlog?';
    const alone = deliveredPassages((await ask(POINTS_AND_NAMES)).system);
    expect(h.kbQueries[0]!.query).toBe(POINTS_AND_NAMES);

    h.sessions.set('client-1|both-gates', UNRELATED_HISTORY);
    const withHistory = deliveredPassages(
      (await ask(POINTS_AND_NAMES, { session_id: 'both-gates' })).system);
    expect(h.kbQueries[0]!.query).toBe(POINTS_AND_NAMES);
    expect(withHistory).toEqual(alone);
  });

  // A named thing may be BUILT from the words a reference is built from: the
  // head noun of "a point of order" is a placeholder, the modifier of "the
  // First Amendment" is an ordinal, and "the fourth estate" is both. None of
  // them selects anything from an earlier turn. Treating the discount list as
  // evidence sent all three the previous conversation; nothing here is special-
  // cased, and a phrase added to this list must pass on the general rule.
  const NAMED_CONCEPTS = [
    'What is a point of order?',
    'What is the First Amendment?',
    'What is the fourth estate?',
  ];

  it.each(NAMED_CONCEPTS)('keeps its own retrieval inputs after either history: %s', async (question) => {
    const alone = deliveredPassages((await ask(question)).system);
    expect(h.kbQueries[0]!.query).toBe(question);
    expect(alone.length).toBeGreaterThan(0);

    h.sessions.set('client-1|named', priorTurns);
    const stored = deliveredPassages((await ask(question, { session_id: 'named' })).system);
    expect(h.kbQueries[0]!.query).toBe(question);
    expect(stored).toEqual(alone);

    const browser = deliveredPassages(
      (await ask(question, { conversation_history: priorTurns })).system);
    expect(h.kbQueries[0]!.query).toBe(question);
    expect(browser).toEqual(alone);
    expect(browser.map((p) => p.url)).not.toContain(TARGET_URL);
  });

  // A short question names few subjects, and "few subjects" was once the whole
  // test for a reference. "What is inflation?" is not asking about the previous
  // turn; it is asking about inflation, and it is perfectly searchable on its
  // own. Its retrieval inputs and its delivered evidence must not move because
  // something unrelated was said before it.
  const SHORT_SUBJECT = 'What is inflation?';

  it('sends a short named subject to the knowledge-base leg alone, after either history', async () => {
    await ask(SHORT_SUBJECT);
    const alone = h.kbQueries[0]!.query;
    expect(alone).toBe(SHORT_SUBJECT);

    h.sessions.set('client-1|short-1', UNRELATED_HISTORY);
    await ask(SHORT_SUBJECT, { session_id: 'short-1' });
    expect(h.kbQueries[0]!.query).toBe(alone);

    await ask(SHORT_SUBJECT, { conversation_history: priorTurns });
    expect(h.kbQueries[0]!.query).toBe(alone);
  });

  it('delivers byte-identical passages for a short named subject after unrelated history', async () => {
    const alone = deliveredPassages((await ask(SHORT_SUBJECT)).system);
    expect(alone.length).toBeGreaterThan(0);

    h.sessions.set('client-1|short-2', UNRELATED_HISTORY);
    const stored = deliveredPassages((await ask(SHORT_SUBJECT, { session_id: 'short-2' })).system);
    expect(stored).toEqual(alone);

    const browser = deliveredPassages(
      (await ask(SHORT_SUBJECT, { conversation_history: priorTurns })).system);
    expect(browser).toEqual(alone);
    // The conversation's subject stayed out of this question's evidence.
    expect(browser.map((p) => p.url)).not.toContain(TARGET_URL);
  });
});
