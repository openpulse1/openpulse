import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { installNetworkTrap, makeSupabase, networkAttempts, type Corpus, type SynthArticle, type Ev } from './agent-eval/harness';

// ---------------------------------------------------------------------------
// POSITIONAL REQUESTS THAT CANNOT BE RESOLVED, through the real chat route.
//
// After G, a request for ONE item of an earlier list that could not be
// identified - "the last issue", the third issue of two, "the second issue" of
// an answer that never listed anything - fell back to searching with the whole
// recent conversation. The relevance ladder then delivered the first subject in
// it whichever item was asked for, and an answer was generated as though the
// reference had been resolved. Where the first subject happened to be the one
// meant, that looked like success.
//
// Such a request now receives a fixed clarification, decided before the usage
// lease, keyword extraction, retrieval and answer generation. Everything else
// is answered: resolved ordinals, ordinary follow-ups, named concepts and
// self-contained questions exactly as before, and comparisons and "both" by
// searching for each listed subject (agent-multi-subject-retrieval.test.ts).
//
// Retrieval, evidence assembly, the session reader, the resolver and the
// route's budgeting are real; auth, the usage lease, knowledge/PMG search,
// keyword extraction, writes, the query log and the provider are stubbed and
// recorded. Nothing here evaluates a generated answer.
// ---------------------------------------------------------------------------

type Turn = { role: string; content: string };

const h = vi.hoisted(() => ({
  client: null as unknown,
  clientMode: 'ok' as 'ok' | 'throws',
  sessionMode: 'ok' as 'ok' | 'error',
  sessions: new Map<string, Array<{ role: string; content: string }>>(),
  events: [] as string[],
  sessionReads: [] as Array<Record<string, string>>,
  chunks: [] as Array<{ content: string; source: string }>,
  kbQueries: [] as Array<{ query: string; keywords: string | undefined }>,
  pmgQueries: 0,
  extracts: [] as string[],
  inputs: [] as Array<{ system: string; user: string }>,
  appended: [] as Array<{ clientId: string; sessionId: string; exchange: Array<{ role: string; content: string }> }>,
  leases: [] as Array<Record<string, unknown>>,
  releases: [] as Array<Record<string, unknown>>,
  lease: { ok: true, token: 'offline' } as Record<string, unknown>,
  queryLogs: [] as Array<Record<string, unknown>>,
  /** Reads of the tenant profile the route adds to the answer request. */
  profileReads: 0,
  dbLog: [] as string[],
}));
vi.mock('@/lib/supabase/server', () => ({
  createServiceClient: () => {
    if (h.clientMode === 'throws') throw new Error('supabaseUrl is required.');
    return h.client;
  },
}));
vi.mock('@/lib/auth/get-client', () => ({
  getCurrentClientOrThrow: async () => ({ id: 'client-1', userId: 'user-1', plan: 'tier2' }),
  handleAuthError: () => new Response('Unauthorized', { status: 401 }),
}));
vi.mock('@/lib/redis/paid-usage-guard', () => ({
  acquirePaidUsage: async (params: Record<string, unknown>) => {
    h.events.push('lease'); h.leases.push(params); return h.lease;
  },
  releasePaidUsage: async (params: Record<string, unknown>) => {
    h.events.push('release'); h.releases.push(params);
  },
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
  searchPmgContent: async () => { h.pmgQueries += 1; return []; },
}));
// The real extractor is a provider call. Returning the query unchanged is the
// extractor's own documented degraded path (simplifyQuestion), so the terms
// under test are the ones production falls back to, not an invention.
vi.mock('@/lib/knowledge/extract-keywords', () => ({
  extractKeywords: async (q: string) => { h.extracts.push(q); return q; },
}));
vi.mock('@/lib/ai/agent-context', async (original) => ({
  ...await original<typeof import('@/lib/ai/agent-context')>(),
  appendAgentSession: async (clientId: string, sessionId: string, exchange: Array<{ role: string; content: string }>) => {
    h.appended.push({ clientId, sessionId, exchange: exchange.map(({ role, content }) => ({ role, content })) });
    return { ok: true, stored: 2, created: true, duplicate: false };
  },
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
// nowhere else. Both titles carry an ordinal of their own - "a second month",
// "a third week" - because an earlier answer quoting a headline must not be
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

function database() {
  const { client, log } = makeSupabase({ articles: [FIRST_TARGET, SECOND_TARGET, ...FILLERS], entities: [] } as Corpus);
  h.dbLog = log;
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
            h.events.push('read');
            h.sessionReads.push({ ...filters });
            if (h.sessionMode === 'error') return { data: null, error: { code: 'XX000' } };
            const messages = h.sessions.get(`${filters.client_id}|${filters.session_id}`);
            return { data: messages ? { messages: structuredClone(messages) } : null, error: null };
          },
        };
        return query;
      }
      if (table === 'client_preferences') {
        const query = {
          select: () => query, eq: () => query,
          single: async () => { h.profileReads += 1; return { data: null, error: null }; },
        };
        return query;
      }
      if (table === 'agent_queries') {
        return { insert: async (row: Record<string, unknown>) => { h.queryLogs.push(row); return { error: null }; } };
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
  h.clientMode = 'ok'; h.sessionMode = 'ok'; h.lease = { ok: true, token: 'offline' };
  h.sessions.clear(); h.chunks = [];
  database();
});
afterEach(() => {
  expect(networkAttempts()).toEqual([]);
  vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks();
});

type SseEvent = { type: string; text?: string; tokens_used?: number };

async function send(message: string, extra: Record<string, unknown> = {}) {
  h.inputs = []; h.kbQueries = []; h.extracts = []; h.pmgQueries = 0; h.events = []; h.sessionReads = [];
  h.appended = []; h.leases = []; h.releases = []; h.queryLogs = []; h.profileReads = 0;
  h.dbLog.length = 0;
  const res = await POST(new NextRequest('https://app.test/api/agent/chat', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ message, request_type: 'query', ...extra }),
  }));
  const body = await res.text();
  const events: SseEvent[] = body.split('\n\n')
    .filter((block) => block.startsWith('data: '))
    .map((block) => JSON.parse(block.slice('data: '.length)) as SseEvent);
  return { status: res.status, events };
}

const deliveredText = (events: SseEvent[]) => events.filter((e) => e.type === 'text').map((e) => e.text).join('');

/** An answered request: retrieval ran and exactly one answer was generated
 *  inside the final ceiling. */
async function ask(message: string, extra: Record<string, unknown> = {}) {
  const { status, events } = await send(message, extra);
  expect(status).toBe(200);
  expect(deliveredText(events)).toBe('Stub.');
  expect(events.at(-1)).toEqual({ type: 'done', tokens_used: 1 });
  expect(h.inputs).toHaveLength(1);
  const input = h.inputs[0]!;
  expect(Math.ceil(input.system.length / 4) + Math.ceil(input.user.length / 4)).toBeLessThanOrEqual(FINAL_INPUT_TOKEN_BUDGET);
  return input;
}

/** A clarified request: the fixed text is delivered and nothing was
 *  extracted, searched for, generated or charged against the allowance. */
async function clarify(message: string, extra: Record<string, unknown>, expected: string) {
  const { status, events } = await send(message, extra);
  expect(status).toBe(200);
  expect(deliveredText(events)).toBe(expected);
  expect(events.filter((e) => e.type === 'done')).toEqual([{ type: 'done', tokens_used: 0 }]);
  expect(events.at(-1)?.type).toBe('done');
  expect(h.inputs).toEqual([]);
  expect(h.extracts).toEqual([]);
  expect(h.kbQueries).toEqual([]);
  expect(h.pmgQueries).toBe(0);
  // No article, entity, narrative, memory or profile query reached the database.
  expect(h.dbLog).toEqual([]);
  expect(h.profileReads).toBe(0);
  expect(h.leases).toEqual([]);
  expect(h.releases).toEqual([]);
}

/** A delivered passage, by the three things that identify it in the request:
 *  what was said, where it came from, and which record it is. */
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
const queryOf = () => h.kbQueries[0]!.query;

const FIRST_URL = 'https://wire.example/soweto-water-repairs';
const SECOND_URL = 'https://wire.example/mabopane-rail-delays';
const targetsIn = (system: string) => deliveredPassages(system).filter((p) => p.url === FIRST_URL || p.url === SECOND_URL);

const RESOLVED_FIRST = 'What more about the Soweto water repairs?';
const RESOLVED_SECOND = 'What more about the Mabopane rail delays?';
const ASK_FIRST = 'What more about the first issue?';
const ASK_SECOND = 'What more about the second issue?';
const ASK_LAST = 'What more about the last issue?';

const PRIOR_Q = 'Which service delivery issues are being reported?';
const ORDINAL_A = 'The first issue is the Soweto water repairs [The Witness]. '
  + 'The second issue is the Mabopane rail delays [Rail Monitor].';
const NUMBERED_A = '1. Soweto water repairs are into a second month [The Witness].\n'
  + '2. Mabopane rail delays stretch on [Rail Monitor].';
const BULLET_A = '- Soweto water repairs are into a second month [The Witness].\n'
  + '- Mabopane rail delays stretch on [Rail Monitor].';
/** Two subjects, one per sentence, and no marker that separates them. */
const UNSTRUCTURED_A = 'Soweto water repairs are into a second month [The Witness]. '
  + 'Mabopane rail delays stretch on [Rail Monitor].';
/** ONE subject described across several sentences, with an ordinal inside a
 *  clause. Nothing here is a second issue. */
const ONE_SUBJECT_A = 'The Soweto water repairs [The Witness] have entered a second month. '
  + 'Crews say the backlog keeps growing. Residents expect the work to run into June.';

const turnsFor = (answer: string): Turn[] => [
  { role: 'user', content: PRIOR_Q },
  { role: 'assistant', content: answer },
];
const wholeSlice = (answer: string, question: string) => `${answer} ${PRIOR_Q} ${question}`;

/** The fixed replies. Asserted as literal text so a change of wording is a
 *  visible change here, and so no list content can be carried in them. */
const UNIDENTIFIED = "I can't tell which one you mean from our conversation. "
  + "Please name it, and I'll look up the right information.";
const OUT_OF_RANGE = "That position isn't in the most recent list in our conversation. "
  + "Please name the one you mean, and I'll look up the right information.";
const UNAVAILABLE = "I couldn't load our earlier conversation, so I can't tell which one you mean. "
  + "Please name it, and I'll look up the right information.";

/** Both ways history reaches the route. Every case is asserted through each,
 *  because they are assembled on different paths. */
const HISTORIES: Array<[string, (turns: Turn[], id: string) => Record<string, unknown>]> = [
  ['stored', (turns, id) => { h.sessions.set(`client-1|${id}`, turns); return { session_id: id }; }],
  ['browser', (turns) => ({ conversation_history: turns })],
];

const UNRESOLVED = [
  ['last', ASK_LAST, ORDINAL_A, UNIDENTIFIED],
  ['latter', 'What more about the latter?', ORDINAL_A, UNIDENTIFIED],
  ['former', 'What more about the former?', ORDINAL_A, UNIDENTIFIED],
  ['other one', 'What more about the other one?', ORDINAL_A, UNIDENTIFIED],
  ['sixth', 'What more about the sixth issue?', ORDINAL_A, UNIDENTIFIED],
  ['that sixth', 'What more about that sixth issue?', ORDINAL_A, UNIDENTIFIED],
  // "tell" is a subject word to the gate, and "sixth" is in no set that
  // discounts it; counted as two subjects, this was searched for as its words.
  ['sixth after "tell me"', 'Tell me more about the sixth issue.', ORDINAL_A, UNIDENTIFIED],
  ['third of two', 'What more about the third issue?', ORDINAL_A, OUT_OF_RANGE],
  ['second of unstructured prose', ASK_SECOND, UNSTRUCTURED_A, UNIDENTIFIED],
  ['last of a numbered list', ASK_LAST, NUMBERED_A, UNIDENTIFIED],
  ['last of a bulleted list', ASK_LAST, BULLET_A, UNIDENTIFIED],
  ['second of one subject over several sentences', ASK_SECOND, ONE_SUBJECT_A, UNIDENTIFIED],
] as const;

describe.each(HISTORIES)('an unresolvable position is clarified, not guessed, through %s history', (name, withHistory) => {
  it.each(UNRESOLVED)('%s', async (label, question, answer, expected) => {
    const id = label.replace(/\W+/g, '-');
    await clarify(question, withHistory(turnsFor(answer), id), expected);
    // The clarification is a completed exchange and is kept like any other, so
    // the user can answer it; with no session there is nothing to keep it in.
    if (name === 'stored') {
      expect(h.sessionReads).toEqual([{ client_id: 'client-1', session_id: id }]);
      expect(h.appended).toEqual([{
        clientId: 'client-1', sessionId: id,
        exchange: [{ role: 'user', content: question }, { role: 'assistant', content: expected }],
      }]);
    } else {
      expect(h.sessionReads).toEqual([]);
      expect(h.appended).toEqual([]);
    }
  });
});

/** Both listed subjects, as the resolver joins them inside the allowance. */
const BOTH_ITEMS = 'first issue is the Soweto water repairs [The Witness]. '
  + 'second issue is the Mabopane rail delays [Rail Monitor].';

describe.each(HISTORIES)('everything else is answered, not clarified, through %s history', (_name, withHistory) => {
  // [label, question, earlier answer, retrieval reference ('' = the question
  //  alone), the target passages delivered]. A comparison and "both" search
  // for each listed subject and deliver both passages. Ordinary follow-ups keep
  // the whole slice and deliver only the water passage: that is its coverage
  // limit, recorded here so a change to it is visible, not accepted.
  const RETAINED = [
    ['first, selected', ASK_FIRST, ORDINAL_A, 'first issue is the Soweto water repairs [The Witness].', ['first']],
    ['second, selected', ASK_SECOND, ORDINAL_A, 'second issue is the Mabopane rail delays [Rail Monitor].', ['second']],
    ['second of a numbered list, selected', ASK_SECOND, NUMBERED_A, 'Mabopane rail delays stretch on [Rail Monitor].', ['second']],
    ['a comparison of two positions', 'Is the first issue worse than the second issue?', ORDINAL_A, BOTH_ITEMS, ['first', 'second']],
    ['both issues', 'What more about both issues?', ORDINAL_A, BOTH_ITEMS, ['first', 'second']],
    ['an ordinary follow-up', 'Tell me more about that.', ORDINAL_A, 'slice', ['first']],
    ['an ordinary follow-up on one subject', 'Tell me more about that.', ONE_SUBJECT_A, 'slice', ['first']],
    ['plural positions', 'What more about the last issues?', ORDINAL_A, 'slice', ['first']],
    ['a date, not a position', 'What happened on the sixth?', UNSTRUCTURED_A, '', []],
    ['a date built from a supported ordinal', 'What happened on the second?', UNSTRUCTURED_A, 'slice', ['first']],
    ['"at first"', 'What did they say at first?', UNSTRUCTURED_A, 'slice', ['first']],
  ] as const;

  it.each(RETAINED)('%s', async (label, question, answer, reference, targets) => {
    const passages = {
      first: deliveredPassages((await ask(RESOLVED_FIRST)).system).find((p) => p.url === FIRST_URL)!,
      second: deliveredPassages((await ask(RESOLVED_SECOND)).system).find((p) => p.url === SECOND_URL)!,
    };
    expect(passages.first.excerpt).toContain(DECISIVE_FIRST);
    expect(passages.second.excerpt).toContain(DECISIVE_SECOND);

    const { system } = await ask(question, withHistory(turnsFor(answer), label.replace(/\W+/g, '-')));
    let expectedQuery = `${reference} ${question}`;
    if (reference === 'slice') expectedQuery = wholeSlice(answer, question);
    if (reference === '') expectedQuery = question;
    expect(queryOf()).toBe(expectedQuery);
    expect(h.kbQueries[0]!.keywords).toBe(expectedQuery);
    expect(h.extracts).toEqual([expectedQuery]);
    expect(queryOf().length).toBeLessThanOrEqual(600 + question.length + 1);
    expect(targetsIn(system)).toEqual(targets.map((t) => passages[t]));
    // History chose what to search for; it never becomes evidence.
    expect(system).not.toContain(answer);
  });
});

describe('a question that names its own subject is never clarified', () => {
  it.each([
    'What is the First Amendment?',
    'What is the fourth estate?',
    'What is the Sixth Amendment?',
    'Who chaired the seventh parliament?',
    'What did the former president say?',
    'What happened last week?',
    'How does the second issue affect Soweto residents?',
  ])('%s', async (question) => {
    const alone = deliveredPassages((await ask(question)).system);
    expect(queryOf()).toBe(question);

    h.sessions.set('client-1|named', turnsFor(ORDINAL_A));
    const stored = deliveredPassages((await ask(question, { session_id: 'named' })).system);
    expect(queryOf()).toBe(question);
    expect(stored).toEqual(alone);

    const browser = deliveredPassages((await ask(question, { conversation_history: turnsFor(UNSTRUCTURED_A) })).system);
    expect(queryOf()).toBe(question);
    expect(browser).toEqual(alone);
  });
});

describe('history that is missing is not history that is empty', () => {
  it('searches on the question alone when there is no conversation at all', async () => {
    const { system } = await ask(ASK_LAST);
    expect(queryOf()).toBe(ASK_LAST);
    expect(targetsIn(system)).toEqual([]);
  });

  it('searches on the question alone when the stored session is confirmed empty', async () => {
    const { system } = await ask(ASK_LAST, { session_id: 'empty' });
    expect(h.sessionReads).toEqual([{ client_id: 'client-1', session_id: 'empty' }]);
    expect(queryOf()).toBe(ASK_LAST);
    expect(targetsIn(system)).toEqual([]);
  });

  it('clarifies, and says why, when the stored session cannot be read', async () => {
    h.sessionMode = 'error';
    await clarify(ASK_SECOND, { session_id: 'broken' }, UNAVAILABLE);
    expect(h.sessionReads).toEqual([{ client_id: 'client-1', session_id: 'broken' }]);
    expect(h.appended).toEqual([{
      clientId: 'client-1', sessionId: 'broken',
      exchange: [{ role: 'user', content: ASK_SECOND }, { role: 'assistant', content: UNAVAILABLE }],
    }]);
  });

  it('clarifies, and says why, when no database client can be created for the session', async () => {
    h.clientMode = 'throws';
    await clarify(ASK_SECOND, { session_id: 'no-client' }, UNAVAILABLE);
    expect(h.sessionReads).toEqual([]);
    expect(h.appended).toEqual([]);
    const persistence = vi.mocked(console.log).mock.calls
      .filter((c) => c[0] === '[agent/chat] session persistence').map((c) => c[1]);
    expect(persistence).toEqual([expect.objectContaining({ deterministic: true, state: 'no_client', history_unavailable: true })]);
  });

  it('still resolves from browser history when the stored session cannot be read', async () => {
    h.sessionMode = 'error';
    const { system } = await ask(ASK_SECOND, { session_id: 'broken', conversation_history: turnsFor(ORDINAL_A) });
    expect(queryOf()).toBe(`second issue is the Mabopane rail delays [Rail Monitor]. ${ASK_SECOND}`);
    expect(targetsIn(system).map((p) => p.url)).toEqual([SECOND_URL]);
  });

  it('clarifies, and says why, when the stored session cannot be read and the browser turns do not list', async () => {
    h.sessionMode = 'error';
    await clarify(ASK_SECOND, { session_id: 'broken', conversation_history: turnsFor(UNSTRUCTURED_A) }, UNAVAILABLE);
  });
});

describe('the decision reads only this tenant and keeps the document restriction', () => {
  it("is never made from another tenant's list under the same session id", async () => {
    h.sessions.set('client-2|shared', turnsFor(ORDINAL_A));
    const { system, user } = await ask(ASK_LAST, { session_id: 'shared' });
    expect(h.sessionReads).toEqual([{ client_id: 'client-1', session_id: 'shared' }]);
    expect(user).toBe(`user: ${ASK_LAST}`);
    expect(queryOf()).toBe(ASK_LAST);
    expect(targetsIn(system)).toEqual([]);
  });

  it("clarifies from this tenant's own history even when another tenant's would resolve", async () => {
    h.sessions.set('client-2|mixed', turnsFor(ORDINAL_A));
    h.sessions.set('client-1|mixed', turnsFor(UNSTRUCTURED_A));
    await clarify(ASK_SECOND, { session_id: 'mixed' }, UNIDENTIFIED);
    expect(h.sessionReads).toEqual([{ client_id: 'client-1', session_id: 'mixed' }]);
  });

  const DOC_FOLLOW_UP = 'What more does the DA manifesto say about the second one?';
  const CHUNK = 'The DA will transfer full title deeds to beneficiaries of state-subsidised housing within five years.';

  it('clarifies a document follow-up whose earlier answer listed nothing, without searching the documents', async () => {
    h.chunks = [{ source: 'DA 2024 Election Manifesto', content: CHUNK }];
    h.sessions.set('client-1|doc', [
      { role: 'user', content: 'What does the DA 2024 election manifesto say about housing?' },
      { role: 'assistant', content: 'The manifesto covers title deeds for RDP homes and rental stock for municipalities.' },
    ]);
    await clarify(DOC_FOLLOW_UP, { session_id: 'doc' }, UNIDENTIFIED);
  });

  it('still answers a resolved document follow-up only from the knowledge base', async () => {
    h.chunks = [{ source: 'DA 2024 Election Manifesto', content: CHUNK }];
    h.sessions.set('client-1|doc', [
      { role: 'user', content: 'What does the DA 2024 election manifesto say about housing?' },
      { role: 'assistant', content: 'The first commitment is title deeds for RDP homes. '
        + 'The second commitment is rental stock for municipalities.' },
    ]);
    const { system } = await ask(DOC_FOLLOW_UP, { session_id: 'doc' });
    expect(queryOf()).toBe(`second commitment is rental stock for municipalities. ${DOC_FOLLOW_UP} 2024`);
    expect(system).toContain('Answer only from KNOWLEDGE BASE EVIDENCE');
    expect(system).toContain(CHUNK);
    expect(deliveredPassages(system)).toEqual([]);
  });
});

describe('the usage lease is never taken for a clarification', () => {
  it('clarifies with one session read and no lease at all', async () => {
    h.sessions.set('client-1|lease', turnsFor(ORDINAL_A));
    await clarify(ASK_LAST, { session_id: 'lease' }, UNIDENTIFIED);
    expect(h.events).toEqual(['read']);
  });

  it('reads a positional request once, before the lease, then answers and releases it', async () => {
    h.sessions.set('client-1|lease', turnsFor(ORDINAL_A));
    const { system } = await ask(ASK_SECOND, { session_id: 'lease' });
    expect(h.events).toEqual(['read', 'lease', 'release']);
    expect(h.releases).toEqual([{ userId: 'user-1', clientId: 'client-1', token: 'offline' }]);
    expect(targetsIn(system).map((p) => p.url)).toEqual([SECOND_URL]);
  });

  it('still loads the client profile for a positional request that has no session', async () => {
    // With no session the positional read opens no client. Answering it must
    // still open one, or the request is answered without the tenant's profile.
    await ask(ASK_SECOND, { conversation_history: turnsFor(ORDINAL_A) });
    expect(h.profileReads).toBe(1);
  });

  it('keeps the lease first for every other request', async () => {
    h.sessions.set('client-1|lease', turnsFor(ORDINAL_A));
    await ask('Tell me more about that.', { session_id: 'lease' });
    expect(h.events).toEqual(['lease', 'read', 'release']);
  });

  it('refuses a resolved positional request over its limit without retrieving or releasing', async () => {
    h.lease = { ok: false, status: 429, error: 'RATE_LIMITED', retryAfterSeconds: 7, scope: 'user_day' };
    h.sessions.set('client-1|limited', turnsFor(ORDINAL_A));
    const { status } = await send(ASK_SECOND, { session_id: 'limited' });
    expect(status).toBe(429);
    expect(h.events).toEqual(['read', 'lease']);
    expect(h.inputs).toEqual([]);
    expect(h.extracts).toEqual([]);
    expect(h.kbQueries).toEqual([]);
    expect(h.appended).toEqual([]);
  });
});

describe('a clarification is delivered, recorded and logged like any other reply', () => {
  it('logs one query row, marked as the local clarification', async () => {
    h.sessions.set('client-1|log', turnsFor(ORDINAL_A));
    await clarify(ASK_LAST, { session_id: 'log' }, UNIDENTIFIED);
    await vi.waitFor(() => expect(h.queryLogs).toHaveLength(1));
    expect(h.queryLogs[0]).toEqual({
      client_id: 'client-1', query_text: ASK_LAST, response_preview: UNIDENTIFIED,
      tokens_used: 0, model_used: 'deterministic-clarification', web_search_used: false,
    });
  });

  it('records the persistence outcome with the reason it could not resolve', async () => {
    h.sessions.set('client-1|why', turnsFor(ORDINAL_A));
    await clarify('What more about the third issue?', { session_id: 'why' }, OUT_OF_RANGE);
    const persistence = vi.mocked(console.log).mock.calls
      .filter((c) => c[0] === '[agent/chat] session persistence').map((c) => c[1]);
    expect(persistence).toEqual([expect.objectContaining({
      deterministic: true, saved: true, state: 'saved',
      history_loaded: 2, history_unavailable: false, reference_unresolved: 'out_of_range',
    })]);
  });
});

describe('the reference allowance still holds', () => {
  const huge = [{ role: 'user', content: 'q'.repeat(4_000) }, { role: 'assistant', content: 'a'.repeat(4_000) }];

  it('bounds an ordinary follow-up at 600 characters of conversation', async () => {
    const FOLLOW = 'Tell me more about that.';
    await ask(FOLLOW, { conversation_history: huge });
    expect(queryOf().endsWith(` ${FOLLOW}`)).toBe(true);
    expect(queryOf().slice(0, -(FOLLOW.length + 1))).toHaveLength(600);
  });

  it('sends none of an oversized conversation anywhere for an unresolvable position', async () => {
    await clarify(ASK_FIRST, { conversation_history: huge }, UNIDENTIFIED);
  });
});
