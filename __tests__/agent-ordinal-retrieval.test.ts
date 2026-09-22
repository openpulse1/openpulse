import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { installNetworkTrap, makeSupabase, networkAttempts, type Corpus, type SynthArticle, type Ev } from './agent-eval/harness';

// ---------------------------------------------------------------------------
// ORDINAL SUBJECT SELECTION, through the real chat route.
//
// A follow-up reference now reaches retrieval, but as the whole recent
// conversation: "the first issue" and "the second issue" were sent as the same
// text, and the relevance ladder returned the same passage for both. Where the
// earlier answer named two subjects, the second one could not be asked about at
// all — its passage was never delivered.
//
// The question under test is whether an ordinal selects the subject it names,
// and what happens when nothing in the earlier turn supports the selection.
// Evidence is compared by rendered passage id, text and provenance; the
// retrieval inputs are asserted as the strings the legs were actually called
// with, because a delivered passage can be right for the wrong reason.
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

// TWO subjects, each with its own decisive sentence in exactly one article and
// nowhere else. An ordinal that selects the wrong one cannot hide behind a
// shared corpus. Both titles carry an ordinal of their own — "a second month",
// "a third week" — because an earlier answer quoting a headline must not be
// mistaken for an enumeration.
const DECISIVE_FIRST = 'the repair backlog reached 118 burst mains';
const FIRST_TARGET = article({
  id: 'soweto-water-repairs',
  title: 'Soweto water repairs enter a second month',
  source_name: 'The Witness',
  content: `Crews returned to Soweto on Monday. The municipality confirmed ${DECISIVE_FIRST} across the `
    + 'southern reservoir zone, and said the repairs would continue into June.',
  published_at: hoursAgo(40), created_at: hoursAgo(40),
});
const DECISIVE_SECOND = 'the Mabopane line lost 42 peak services';
const SECOND_TARGET = article({
  id: 'mabopane-rail-delays',
  title: 'Mabopane rail delays stretch into a third week',
  source_name: 'Rail Monitor',
  content: `Commuters faced a third week of disruption. PRASA confirmed ${DECISIVE_SECOND} during the `
    + 'morning window, and said the recovery plan would run to the end of the quarter.',
  published_at: hoursAgo(42), created_at: hoursAgo(42),
});

/** Newer, unrelated reporting, and deliberately about neither subject: enough
 *  of it that the recency leg cannot reach either target on its own. */
const FILLERS = Array.from({ length: 60 }, (_, i) => article({
  id: `filler-${i}`,
  title: `Provincial budget briefing ${i}`,
  source_name: 'Filler Daily',
  content: `Treasury officials briefed reporters on the provincial budget ${i}. `
    + 'Departments were told to expect tighter ceilings over the coming term.',
  published_at: hoursAgo(1 + i * 0.5), created_at: hoursAgo(1 + i * 0.5),
}));

function database(corpus: Partial<Corpus> = {}) {
  const { client } = makeSupabase({ articles: [FIRST_TARGET, SECOND_TARGET, ...FILLERS], entities: [], ...corpus } as Corpus);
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
const queryOf = () => h.kbQueries[0]!.query;

const FIRST_URL = 'https://wire.example/soweto-water-repairs';
const SECOND_URL = 'https://wire.example/mabopane-rail-delays';

const RESOLVED_FIRST = 'What more about the Soweto water repairs?';
const RESOLVED_SECOND = 'What more about the Mabopane rail delays?';
const ASK_FIRST = 'What more about the first issue?';
const ASK_SECOND = 'What more about the second issue?';

const PRIOR_Q = 'Which service delivery issues are being reported?';
const ORDINAL_A = 'The first issue is the Soweto water repairs [The Witness]. '
  + 'The second issue is the Mabopane rail delays [Rail Monitor].';

/** The same two subjects in each shape a prior answer realistically takes. */
const NUMBERED_A = '1. Soweto water repairs are into a second month [The Witness].\n'
  + '2. Mabopane rail delays stretch on [Rail Monitor].';
const BULLET_A = '- Soweto water repairs are into a second month [The Witness].\n'
  + '- Mabopane rail delays stretch on [Rail Monitor].';

const turnsFor = (answer: string) => [
  { role: 'user', content: PRIOR_Q },
  { role: 'assistant', content: answer },
];
const priorTurns = turnsFor(ORDINAL_A);

/** Both ways history reaches the route. Every selection case is asserted
 *  through each, because they are assembled on different paths. */
const HISTORIES: Array<[string, (turns: Array<{ role: string; content: string }>, id: string) => Record<string, unknown>]> = [
  ['stored', (turns, id) => { h.sessions.set(`client-1|${id}`, turns); return { session_id: id }; }],
  ['browser', (turns) => ({ conversation_history: turns })],
];

describe('an ordinal selects the subject it names', () => {
  it('delivers each target for the question its ordinal resolves to', async () => {
    const first = deliveredPassages((await ask(RESOLVED_FIRST)).system).find((p) => p.url === FIRST_URL);
    expect(first?.excerpt).toContain(DECISIVE_FIRST);
    expect(first?.source).toBe('The Witness');

    const second = deliveredPassages((await ask(RESOLVED_SECOND)).system).find((p) => p.url === SECOND_URL);
    expect(second?.excerpt).toContain(DECISIVE_SECOND);
    expect(second?.source).toBe('Rail Monitor');
  });

  it.each(HISTORIES)('delivers the first subject for "the first issue" through %s history', async (_name, withHistory) => {
    const resolved = deliveredPassages((await ask(RESOLVED_FIRST)).system).find((p) => p.url === FIRST_URL)!;

    const { system } = await ask(ASK_FIRST, withHistory(priorTurns, 'first'));
    const target = deliveredPassages(system).find((p) => p.url === FIRST_URL);
    expect(target).toBeDefined();
    // Same text, source and date the resolved question was given.
    expect(target).toEqual(resolved);
    // And not by delivering both and letting the reader choose.
    expect(urlsOf(system)).not.toContain(SECOND_URL);
  });

  it.each(HISTORIES)('delivers the second subject for "the second issue" through %s history', async (_name, withHistory) => {
    // The defect this package exists for: this passage was never delivered at
    // all, for any phrasing of the question, through either history.
    const resolved = deliveredPassages((await ask(RESOLVED_SECOND)).system).find((p) => p.url === SECOND_URL)!;

    const { system } = await ask(ASK_SECOND, withHistory(priorTurns, 'second'));
    const target = deliveredPassages(system).find((p) => p.url === SECOND_URL);
    expect(target).toBeDefined();
    expect(target!.excerpt).toContain(DECISIVE_SECOND);
    expect(target!.source).toBe('Rail Monitor');
    expect(target!.date).toBe(hoursAgo(42));
    expect(target).toEqual(resolved);
    expect(urlsOf(system)).not.toContain(FIRST_URL);
  });

  it('sends only the selected subject to the retrieval legs', async () => {
    // The delivered passage can be right by luck. What the legs were called
    // with is the thing the repair actually changed.
    await ask(ASK_FIRST, { conversation_history: priorTurns });
    expect(queryOf()).toBe(`first issue is the Soweto water repairs [The Witness]. ${ASK_FIRST}`);

    await ask(ASK_SECOND, { conversation_history: priorTurns });
    expect(queryOf()).toBe(`second issue is the Mabopane rail delays [Rail Monitor]. ${ASK_SECOND}`);
  });

  it('gives the two ordinals different retrieval inputs and different evidence', async () => {
    await ask(ASK_FIRST, { conversation_history: priorTurns });
    const firstQuery = queryOf();
    const firstUrls = urlsOf(h.inputs[0]!.system);

    await ask(ASK_SECOND, { conversation_history: priorTurns });
    expect(queryOf()).not.toBe(firstQuery);
    expect(urlsOf(h.inputs[0]!.system)).not.toEqual(firstUrls);
  });
});

describe('the structures an ordinal can be selected from', () => {
  it.each(HISTORIES)('selects from a numbered list through %s history', async (_name, withHistory) => {
    const { system } = await ask(ASK_SECOND, withHistory(turnsFor(NUMBERED_A), 'numbered'));
    expect(queryOf()).toBe(`Mabopane rail delays stretch on [Rail Monitor]. ${ASK_SECOND}`);
    expect(deliveredPassages(system).find((p) => p.url === SECOND_URL)?.excerpt).toContain(DECISIVE_SECOND);
    expect(urlsOf(system)).not.toContain(FIRST_URL);
  });

  it.each(HISTORIES)('selects from a bulleted list through %s history', async (_name, withHistory) => {
    // Clearly separated, numbered by nothing. The separation is the marker.
    const { system } = await ask(ASK_SECOND, withHistory(turnsFor(BULLET_A), 'bulleted'));
    expect(queryOf()).toBe(`Mabopane rail delays stretch on [Rail Monitor]. ${ASK_SECOND}`);
    expect(deliveredPassages(system).find((p) => p.url === SECOND_URL)?.excerpt).toContain(DECISIVE_SECOND);
    expect(urlsOf(system)).not.toContain(FIRST_URL);
  });

  it('selects the first item of a numbered list too', async () => {
    const { system } = await ask(ASK_FIRST, { conversation_history: turnsFor(NUMBERED_A) });
    expect(queryOf()).toBe(`Soweto water repairs are into a second month [The Witness]. ${ASK_FIRST}`);
    expect(urlsOf(system)).toContain(FIRST_URL);
    expect(urlsOf(system)).not.toContain(SECOND_URL);
  });

  it.each(HISTORIES)('reaches back past intervening turns through %s history', async (_name, withHistory) => {
    // The enumerating answer is no longer the newest turn. Two unrelated turns
    // sit on top of it, neither of which enumerates anything.
    const turns = [
      ...priorTurns,
      { role: 'user', content: 'And the provincial budget ceilings?' },
      { role: 'assistant', content: 'Treasury has not published the revised ceilings yet.' },
    ];
    const { system } = await ask(ASK_SECOND, withHistory(turns, 'intervening'));
    expect(queryOf()).toBe(`second issue is the Mabopane rail delays [Rail Monitor]. ${ASK_SECOND}`);
    expect(deliveredPassages(system).find((p) => p.url === SECOND_URL)?.excerpt).toContain(DECISIVE_SECOND);
  });
});

describe('an unsupported ordinal reference selects nothing rather than guessing', () => {
  // Conservative handling, defined once. A request for ONE position that the
  // structure cannot support is asked about, with nothing searched for and
  // nothing generated - agent-positional-ambiguity-repro.test.ts covers that
  // reply in full. It used to fall through to the whole-conversation slice,
  // where the first subject was delivered whichever was asked for. A request
  // for two positions searches for each of them - see
  // agent-multi-subject-retrieval.test.ts - and is never narrowed to one.
  const UNIDENTIFIED = "I can't tell which one you mean from our conversation.";
  const OUT_OF_RANGE = "That position isn't in the most recent list in our conversation.";

  async function clarified(message: string, extra: Record<string, unknown>) {
    h.inputs = []; h.kbQueries = [];
    const res = await POST(new NextRequest('https://app.test/api/agent/chat', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message, request_type: 'query', ...extra }),
    }));
    const body = await res.text();
    expect(res.status).toBe(200);
    expect(h.kbQueries).toEqual([]);
    expect(h.inputs).toEqual([]);
    // The reply as the reader receives it, reassembled from its stream events.
    return body.split('\n\n')
      .filter((block) => block.startsWith('data: '))
      .map((block) => JSON.parse(block.slice('data: '.length)) as { type: string; text?: string })
      .filter((event) => event.type === 'text')
      .map((event) => event.text)
      .join('');
  }

  it.each(HISTORIES)('asks when the earlier answer has no structure, through %s history', async (_name, withHistory) => {
    const AMBIGUOUS_A = 'Soweto water repairs are into a second month [The Witness]. '
      + 'Mabopane rail delays stretch on [Rail Monitor].';
    // Two sentences are not an enumeration: one subject is routinely described
    // across two of them, and splitting there would offer a second issue the
    // earlier answer never separated.
    expect(await clarified(ASK_SECOND, withHistory(turnsFor(AMBIGUOUS_A), 'ambiguous'))).toContain(UNIDENTIFIED);
  });

  it('does not treat an ordinal inside a clause as a list marker', async () => {
    // One subject, described with two ordinals that mark nothing. Splitting on
    // them would hand "the first issue" the fragment "first review and await"
    // and retrieve for it; with nothing enumerated, the request is asked about.
    const COINCIDENCE_A = 'The Mabopane rail delays [Rail Monitor] passed a first review '
      + 'and await a second review.';
    expect(await clarified(ASK_FIRST, { conversation_history: turnsFor(COINCIDENCE_A) })).toContain(UNIDENTIFIED);
  });

  it('asks when the markers do not run in list order', async () => {
    // An answer that uses an ordinal twice is not a three-item list. Counting
    // markers instead of reading their order makes the middle sentence the
    // "second issue" and retrieves for April repairs, so the rail subject the
    // answer really did enumerate second is never searched for at all.
    const REPEATED_A = 'The first issue is the Soweto water repairs [The Witness]. '
      + 'The first of those repairs began in April. '
      + 'The second issue is the Mabopane rail delays [Rail Monitor].';
    expect(await clarified(ASK_SECOND, { conversation_history: turnsFor(REPEATED_A) })).toContain(UNIDENTIFIED);
  });

  it('asks when the earlier answer names only one subject', async () => {
    // A lone marker is not a list, so nothing is selected, and the slice that
    // used to retrieve the one named subject did so by position, not by
    // reading the request.
    const SINGLE_A = 'The first issue is the Soweto water repairs [The Witness].';
    expect(await clarified(ASK_FIRST, { conversation_history: turnsFor(SINGLE_A) })).toContain(UNIDENTIFIED);
  });

  it.each(HISTORIES)('asks when the ordinal is past the end of the list, through %s history', async (_name, withHistory) => {
    const ASK_THIRD = 'What more about the third issue?';
    // Not the last item, not the nearest item, and not an older list that
    // happens to be long enough: the reference is simply out of range.
    expect(await clarified(ASK_THIRD, withHistory(priorTurns, 'out-of-range'))).toContain(OUT_OF_RANGE);
  });

  it('searches for each position when the question names two, choosing neither', async () => {
    const BOTH = 'Is the first issue worse than the second issue?';
    await ask(BOTH, { conversation_history: priorTurns });
    expect(queryOf()).toBe('first issue is the Soweto water repairs [The Witness]. '
      + `second issue is the Mabopane rail delays [Rail Monitor]. ${BOTH}`);
  });

  it('asks for positional words that are not resolved', async () => {
    // "last" is positional, but it is relative to a list length that has to be
    // right, and a miscount retrieves a confidently wrong subject. It is not
    // resolved, and this records that.
    const ASK_LAST = 'What more about the last issue?';
    expect(await clarified(ASK_LAST, { conversation_history: priorTurns })).toContain(UNIDENTIFIED);
  });

  it('retrieves on the question alone when there is no conversation at all', async () => {
    const { system } = await ask(ASK_SECOND);
    expect(queryOf()).toBe(ASK_SECOND);
    expect(urlsOf(system)).not.toContain(SECOND_URL);
  });
});

describe('selection keeps the boundaries the reference work already had', () => {
  it('bounds a selected subject at the same 600 characters', async () => {
    const LONG_A = `The first issue is ${'w'.repeat(700)}. `
      + 'The second issue is the Mabopane rail delays [Rail Monitor].';
    await ask(ASK_FIRST, { conversation_history: turnsFor(LONG_A) });
    const query = queryOf();
    expect(query.endsWith(` ${ASK_FIRST}`)).toBe(true);
    // Measured on the string the paid legs were actually called with.
    expect(query.slice(0, -(ASK_FIRST.length + 1))).toHaveLength(600);
  });

  it("never reads another tenant's stored session for the same session id", async () => {
    h.sessions.set('client-2|shared', turnsFor(ORDINAL_A));
    const { system, user } = await ask(ASK_SECOND, { session_id: 'shared' });
    expect(h.sessionReads).toEqual([{ client_id: 'client-1', session_id: 'shared' }]);
    expect(user).toBe(`user: ${ASK_SECOND}`);
    expect(system).not.toContain('Mabopane rail delays [Rail Monitor]');
    // With no history of its own, this tenant gets the unresolved retrieval.
    expect(queryOf()).toBe(ASK_SECOND);
    expect(urlsOf(system)).not.toContain(SECOND_URL);
  });

  it('never renders the selected turn as evidence', async () => {
    h.sessions.set('client-1|not-evidence', priorTurns);
    const { system } = await ask(ASK_SECOND, { session_id: 'not-evidence' });
    // The earlier answer chose what to search for. It is not in the evidence,
    // so a wrong earlier answer can cost this request its retrieval and can
    // never supply it a fact.
    expect(system).not.toContain(ORDINAL_A);
    expect(system).not.toContain(PRIOR_Q);
    for (const passage of deliveredPassages(system)) {
      expect(passage.url).toMatch(/^https:\/\/wire\.example\//);
    }
  });

  it.each([
    'What is the First Amendment?',
    'What is the fourth estate?',
    'What is inflation?',
  ])('leaves a self-contained question untouched beside an enumerating answer: %s', async (question) => {
    const alone = deliveredPassages((await ask(question)).system);
    expect(queryOf()).toBe(question);
    expect(alone.length).toBeGreaterThan(0);

    h.sessions.set('client-1|named', priorTurns);
    const stored = deliveredPassages((await ask(question, { session_id: 'named' })).system);
    expect(queryOf()).toBe(question);
    expect(stored).toEqual(alone);

    const browser = deliveredPassages((await ask(question, { conversation_history: priorTurns })).system);
    expect(queryOf()).toBe(question);
    expect(browser).toEqual(alone);
    expect(browser.map((p) => p.url)).not.toContain(SECOND_URL);
  });
});

describe('an ordinal document follow-up keeps the document-only restriction', () => {
  const CHUNK = 'The DA will transfer full title deeds to beneficiaries of state-subsidised housing within five years.';
  const DOC_HISTORY = [
    { role: 'user', content: 'What does the DA 2024 election manifesto say about housing?' },
    { role: 'assistant', content: 'The first commitment is title deeds for RDP homes. '
      + 'The second commitment is rental stock for municipalities.' },
  ];
  const DOC_FOLLOW_UP = 'What more does the DA manifesto say about the second one?';

  beforeEach(() => {
    h.chunks = Array.from({ length: 6 }, (_, i) => ({
      source: 'DA 2024 Election Manifesto', content: `${CHUNK} Section ${i + 1}.`,
    }));
  });

  it('searches the knowledge base with the selected commitment only', async () => {
    h.sessions.set('client-1|doc', DOC_HISTORY);
    await ask(DOC_FOLLOW_UP, { session_id: 'doc' });
    expect(queryOf()).toBe(`second commitment is rental stock for municipalities. ${DOC_FOLLOW_UP}`);
    expect(queryOf()).not.toContain('title deeds');
  });

  it('still answers only from the knowledge base and delivers no article passage', async () => {
    h.sessions.set('client-1|doc', DOC_HISTORY);
    const { system } = await ask(DOC_FOLLOW_UP, { session_id: 'doc' });
    expect(system).toContain("OpenPulse's document-grounded intelligence analyst");
    expect(system).toContain('Answer only from KNOWLEDGE BASE EVIDENCE');
    expect(system).toContain(CHUNK);
    expect(system).not.toContain('CURRENT ARTICLES (');
    expect(deliveredPassages(system)).toEqual([]);
  });

  it('does not let an enumerating prior turn make the next question document-only', async () => {
    // The restriction is decided from the user's own words, selection or not.
    h.sessions.set('client-1|doc2', DOC_HISTORY);
    const { system } = await ask(ASK_SECOND, { session_id: 'doc2' });
    expect(system).not.toContain('Answer only from KNOWLEDGE BASE EVIDENCE');
    expect(system).toContain('CURRENT ARTICLES (');
  });
});
