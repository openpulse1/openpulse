import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { installNetworkTrap, makeSupabase, networkAttempts, type Corpus, type SynthArticle, type Ev } from './agent-eval/harness';

// ---------------------------------------------------------------------------
// REQUESTS ABOUT SEVERAL LISTED SUBJECTS, through the real chat route.
//
// "Is the first issue worse than the second issue?" and "What more about both
// issues?" reached retrieval with both subjects in the search text, and still
// delivered only the first subject's passage. The article relevance leg is a
// ladder of conjunctions over ONE ordered term list: every term together, then
// the leading three, two, one. No article reports both subjects, so the full
// conjunction found nothing; the leading three terms were all the first
// subject's; that tier matched, and the leg stopped there. The second subject
// was never searched for.
//
// Each listed subject is now searched for on its own, inside the same query
// cap, deadline and 600-character allowance. A request for several subjects
// that cannot all be identified keeps the whole-conversation slice: it is
// never narrowed to one subject and never asked to choose one.
//
// Retrieval, evidence assembly, the session reader, the resolver and the
// route's budgeting are real; auth, the usage lease, knowledge/PMG search,
// keyword extraction, writes, the query log and the provider are stubbed and
// recorded. Nothing here evaluates a generated answer.
// ---------------------------------------------------------------------------

type Turn = { role: string; content: string };

const h = vi.hoisted(() => ({
  client: null as unknown,
  sessions: new Map<string, Array<{ role: string; content: string }>>(),
  events: [] as string[],
  sessionReads: [] as Array<Record<string, string>>,
  chunks: [] as Array<{ content: string; source: string }>,
  kbQueries: [] as Array<{ query: string; keywords: string | undefined }>,
  extracts: [] as string[],
  inputs: [] as Array<{ system: string; user: string }>,
  /** Every article query: the terms of each or() filter it carried, and the
   *  ids it returned. The relevance leg is the only one that filters by term. */
  articleQueries: [] as Array<{ terms: string[]; ids: string[] }>,
  /** A fault injected into relevance queries only: each one returns a driver
   *  error, or each one takes longer than the leg's whole deadline. */
  relevanceFault: 'none' as 'none' | 'error' | 'slow',
}));
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => h.client }));
vi.mock('@/lib/auth/get-client', () => ({
  getCurrentClientOrThrow: async () => ({ id: 'client-1', userId: 'user-1', plan: 'tier2' }),
  handleAuthError: () => new Response('Unauthorized', { status: 401 }),
}));
vi.mock('@/lib/redis/paid-usage-guard', () => ({
  acquirePaidUsage: async () => { h.events.push('lease'); return { ok: true, token: 'offline' }; },
  releasePaidUsage: async () => { h.events.push('release'); },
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
vi.mock('@/lib/knowledge/extract-keywords', () => ({
  extractKeywords: async (q: string) => { h.extracts.push(q); return q; },
}));
vi.mock('@/lib/ai/agent-context', async (original) => ({
  ...await original<typeof import('@/lib/ai/agent-context')>(),
  appendAgentSession: async () => ({ ok: true, stored: 2, created: true, duplicate: false }),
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
// nowhere else, so neither passage can stand in for the other.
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

/** Newer, unrelated reporting about neither subject: enough of it that the
 *  recency leg cannot reach either target on its own. */
const FILLERS = Array.from({ length: 60 }, (_, i) => article({
  id: `filler-${i}`,
  title: `Provincial budget briefing ${i}`,
  source_name: 'Filler Daily',
  content: `Treasury officials briefed reporters on the provincial budget ${i}. `
    + 'Departments were told to expect tighter ceilings over the coming term.',
  published_at: hoursAgo(1 + i * 0.5), created_at: hoursAgo(1 + i * 0.5),
}));

/** Records an article query without altering it: the or() filters and the
 *  rows go through the modelled builder unchanged. */
function recordArticleQuery(query: unknown) {
  const builder = query as Record<string, (...args: unknown[]) => unknown>;
  const record = { terms: [] as string[], ids: [] as string[] };
  h.articleQueries.push(record);
  const or = builder.or!.bind(builder);
  builder.or = (expression: unknown) => {
    record.terms.push(/\*([^*]+)\*/.exec(String(expression))?.[1] ?? '?');
    or(expression);
    return builder;
  };
  const then = builder.then!.bind(builder);
  const recordRows = (value: { data?: Array<{ id: string }> }) => {
    record.ids = (value.data ?? []).map((row) => row.id);
    if (record.terms.length === 0) return value;
    if (h.relevanceFault === 'slow') vi.setSystemTime(Date.now() + 3_100);
    return h.relevanceFault === 'error' ? { data: null, error: { code: 'XX000' } } : value;
  };
  builder.then = (resolve: unknown, reject: unknown) =>
    then((value: { data?: Array<{ id: string }> }) => (resolve as (v: unknown) => unknown)(recordRows(value)), reject);
  return builder;
}

function database(articles: SynthArticle[] = [FIRST_TARGET, SECOND_TARGET, ...FILLERS]) {
  const { client } = makeSupabase({ articles, entities: [] } as Corpus);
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
      if (table === 'articles') return recordArticleQuery(client.from(table));
      return client.from(table);
    },
  };
}

beforeEach(() => {
  installNetworkTrap();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  for (const method of ['log', 'warn', 'error', 'info'] as const) vi.spyOn(console, method).mockImplementation(() => {});
  h.sessions.clear(); h.chunks = []; h.relevanceFault = 'none';
  database();
});
afterEach(() => {
  expect(networkAttempts()).toEqual([]);
  vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks();
});

type SseEvent = { type: string; text?: string; tokens_used?: number };

async function send(message: string, extra: Record<string, unknown> = {}) {
  h.inputs = []; h.kbQueries = []; h.extracts = []; h.events = []; h.sessionReads = []; h.articleQueries = [];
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

/** An answered request: one extraction, one knowledge search, one answer, all
 *  inside the final ceiling. Anything else is not the request under test. */
async function ask(message: string, extra: Record<string, unknown> = {}) {
  const { status, events } = await send(message, extra);
  expect(status).toBe(200);
  expect(deliveredText(events)).toBe('Stub.');
  expect(h.inputs).toHaveLength(1);
  expect(h.extracts).toHaveLength(1);
  expect(h.kbQueries).toHaveLength(1);
  const input = h.inputs[0]!;
  expect(Math.ceil(input.system.length / 4) + Math.ceil(input.user.length / 4)).toBeLessThanOrEqual(FINAL_INPUT_TOKEN_BUDGET);
  return input;
}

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

const FIRST_URL = 'https://wire.example/soweto-water-repairs';
const SECOND_URL = 'https://wire.example/mabopane-rail-delays';
const byUrl = (a: Passage, b: Passage) => a.url.localeCompare(b.url);
const targetsIn = (system: string) => deliveredPassages(system)
  .filter((p) => p.url === FIRST_URL || p.url === SECOND_URL).sort(byUrl);
const queryOf = () => h.kbQueries[0]!.query;
/** The term lists of the relevance leg's queries, in the order they ran. */
const relevanceTiers = () => h.articleQueries.filter((q) => q.terms.length > 0).map((q) => q.terms);

/** Each target passage as its own subject, asked for by name, delivers it.
 *  A multi-subject request must deliver exactly these: same text, source,
 *  date and record. */
async function namedPassages(): Promise<{ first: Passage; second: Passage }> {
  const first = deliveredPassages((await ask('What more about the Soweto water repairs?')).system).find((p) => p.url === FIRST_URL)!;
  const second = deliveredPassages((await ask('What more about the Mabopane rail delays?')).system).find((p) => p.url === SECOND_URL)!;
  expect(first.excerpt).toContain(DECISIVE_FIRST);
  expect(second.excerpt).toContain(DECISIVE_SECOND);
  return { first, second };
}

const PRIOR_Q = 'Which service delivery issues are being reported?';
const ORDINAL_A = 'The first issue is the Soweto water repairs [The Witness]. '
  + 'The second issue is the Mabopane rail delays [Rail Monitor].';
const NUMBERED_A = '1. Soweto water repairs are into a second month [The Witness].\n'
  + '2. Mabopane rail delays stretch on [Rail Monitor].';
const BULLET_A = '- Soweto water repairs are into a second month [The Witness].\n'
  + '- Mabopane rail delays stretch on [Rail Monitor].';
const UNSTRUCTURED_A = 'Soweto water repairs are into a second month [The Witness]. '
  + 'Mabopane rail delays stretch on [Rail Monitor].';
const THREE_A = `${ORDINAL_A} The third issue is the Tembisa clinic queues [Metro Wire].`;

/** The items G splits each list into. */
const ORDINAL_ITEMS = [
  'first issue is the Soweto water repairs [The Witness].',
  'second issue is the Mabopane rail delays [Rail Monitor].',
];
const LISTED_ITEMS = [
  'Soweto water repairs are into a second month [The Witness].',
  'Mabopane rail delays stretch on [Rail Monitor].',
];
const EACH_SUBJECT_TIER = [['soweto', 'water', 'repairs'], ['mabopane', 'rail', 'delays']];

const turnsFor = (answer: string): Turn[] => [
  { role: 'user', content: PRIOR_Q },
  { role: 'assistant', content: answer },
];
const wholeSlice = (answer: string, question: string) => `${answer} ${PRIOR_Q} ${question}`;

const UNIDENTIFIED = "I can't tell which one you mean from our conversation. "
  + "Please name it, and I'll look up the right information.";

/** Both ways history reaches the route; they are assembled on different paths. */
const HISTORIES: Array<[string, (turns: Turn[], id: string) => Record<string, unknown>]> = [
  ['stored', (turns, id) => { h.sessions.set(`client-1|${id}`, turns); return { session_id: id }; }],
  ['browser', (turns) => ({ conversation_history: turns })],
];
const sessionIdFor = (label: string) => label.replace(/\W+/g, '-');

describe.each(HISTORIES)('a request about several listed subjects retrieves each of them, through %s history', (_name, withHistory) => {
  const REQUESTS = [
    ['a comparison', 'Is the first issue worse than the second issue?', ORDINAL_A, ORDINAL_ITEMS],
    ['both issues', 'What more about both issues?', ORDINAL_A, ORDINAL_ITEMS],
    ['"the first and the second"', 'What about the first and the second?', ORDINAL_A, ORDINAL_ITEMS],
    ['"the first and second issues"', 'Compare the first and second issues.', ORDINAL_A, ORDINAL_ITEMS],
    ['both of them, numbered', 'What more about both of them?', NUMBERED_A, LISTED_ITEMS],
    ['both issues, bulleted', 'What more about both issues?', BULLET_A, LISTED_ITEMS],
  ] as const;

  it.each(REQUESTS)('%s', async (label, question, answer, items) => {
    const { first, second } = await namedPassages();
    const { system } = await ask(question, withHistory(turnsFor(answer), sessionIdFor(label)));

    // Both subjects, and only the listed subjects, are what is searched for:
    // the same text goes to extraction and to the knowledge base.
    const expected = `${items[0]} ${items[1]} ${question}`;
    expect(queryOf()).toBe(expected);
    expect(h.kbQueries[0]!.keywords).toBe(expected);
    expect(h.extracts).toEqual([expected]);
    expect(queryOf().length).toBeLessThanOrEqual(600 + question.length + 1);

    // Each subject gets its own relevance query, inside the leg's query cap.
    expect(relevanceTiers()).toEqual(EACH_SUBJECT_TIER);

    // And each subject's own passage is delivered, exactly as when named.
    expect(targetsIn(system)).toEqual([second, first].sort(byUrl));
    // History chose what to search for; it never becomes evidence.
    expect(system).not.toContain(answer);
  });
});

describe.each(HISTORIES)('single positions, ordinary follow-ups and named subjects are unchanged, through %s history', (_name, withHistory) => {
  it('selects only the first subject for "the first issue"', async () => {
    const { first } = await namedPassages();
    const { system } = await ask('What more about the first issue?', withHistory(turnsFor(ORDINAL_A), 'first'));
    expect(queryOf()).toBe(`${ORDINAL_ITEMS[0]} What more about the first issue?`);
    expect(targetsIn(system)).toEqual([first]);
  });

  it('selects only the second subject for "the second issue"', async () => {
    const { second } = await namedPassages();
    const { system } = await ask('What more about the second issue?', withHistory(turnsFor(ORDINAL_A), 'second'));
    expect(queryOf()).toBe(`${ORDINAL_ITEMS[1]} What more about the second issue?`);
    expect(targetsIn(system)).toEqual([second]);
  });

  it('still asks which one is meant by "the last issue", without retrieving', async () => {
    const { events } = await send('What more about the last issue?', withHistory(turnsFor(ORDINAL_A), 'last'));
    expect(deliveredText(events)).toBe(UNIDENTIFIED);
    expect(h.kbQueries).toEqual([]);
    expect(h.inputs).toEqual([]);
  });

  it('keeps the whole-conversation slice for an ordinary follow-up', async () => {
    const question = 'Tell me more about that.';
    await ask(question, withHistory(turnsFor(ORDINAL_A), 'ordinary'));
    expect(queryOf()).toBe(wholeSlice(ORDINAL_A, question));
  });

  it.each([
    // Two positions that count something other than the list: rounds of one thing.
    'What about the first and second rounds of it?',
    // "Both" of something other than the list.
    'What did both parties say about that?',
  ])('does not read positions or "both" that count something else as listed subjects: %s', async (question) => {
    await ask(question, withHistory(turnsFor(ORDINAL_A), 'counts-else'));
    expect(queryOf()).toBe(wholeSlice(ORDINAL_A, question));
  });

  it.each([
    'What is the First Amendment?',
    'How do the first and second issues affect Soweto residents?',
  ])('keeps question-only retrieval for a question that names its own subject: %s', async (question) => {
    const alone = deliveredPassages((await ask(question)).system);
    expect(queryOf()).toBe(question);
    const withTurns = deliveredPassages((await ask(question, withHistory(turnsFor(ORDINAL_A), 'named'))).system);
    expect(queryOf()).toBe(question);
    expect(withTurns).toEqual(alone);
  });
});

describe('a request for several subjects that cannot all be identified is neither narrowed nor clarified', () => {
  // [label, question, earlier answer]. Each keeps the bounded whole-conversation
  // slice it had before: every listed subject stays in the search text, and no
  // one of them is chosen for the user.
  const UNRESOLVED_SEVERAL = [
    ['a supported and an unsupported position', 'Is the first issue worse than the last issue?', ORDINAL_A],
    ['"the former and the latter"', 'Compare the former and the latter.', ORDINAL_A],
    ['a position past the end of the list', 'Compare the first and third issues.', ORDINAL_A],
    ['"both" of a three-item list', 'What more about both issues?', THREE_A],
    ['"both" after prose that lists nothing', 'What more about both issues?', UNSTRUCTURED_A],
  ] as const;

  it.each(HISTORIES)('through %s history', async (_name, withHistory) => {
    for (const [label, question, answer] of UNRESOLVED_SEVERAL) {
      await ask(question, withHistory(turnsFor(answer), sessionIdFor(label)));
      expect({ label, query: queryOf() }).toEqual({ label, query: wholeSlice(answer, question) });
    }
  });

  it('never clarifies positions past the fifth asked for together', async () => {
    const question = 'Compare the sixth and seventh issues.';
    await ask(question, { conversation_history: turnsFor(ORDINAL_A) });
    // Neither is in any reference set, so this names no reference F reads:
    // it is searched for as its words, as before.
    expect(queryOf()).toBe(question);
  });
});

describe('a subject with no supporting evidence is left without evidence', () => {
  it('delivers the one subject that has support and nothing in place of the other', async () => {
    database([FIRST_TARGET, ...FILLERS]);
    const first = deliveredPassages((await ask('What more about the Soweto water repairs?')).system)
      .find((p) => p.url === FIRST_URL)!;
    expect(first.excerpt).toContain(DECISIVE_FIRST);
    const { system, user } = await ask('What more about both issues?', { conversation_history: turnsFor(ORDINAL_A) });

    // The rail subject WAS searched for; it simply has no record.
    expect(relevanceTiers()).toEqual([['soweto', 'water', 'repairs'], ['mabopane', 'rail', 'delays'], ['mabopane', 'rail']]);
    expect(targetsIn(system)).toEqual([first]);
    expect(deliveredPassages(system).map((p) => p.source)).not.toContain('Rail Monitor');
    // The earlier answer that names the rail subject reaches the model only as
    // reference material, never as a passage.
    expect(system).not.toContain('Mabopane rail delays [Rail Monitor]');
    expect(user).toContain('PRIOR CONVERSATION (reference only');
    const context = vi.mocked(console.log).mock.calls
      .filter((c) => c[0] === '[agent/context] recent article count').map((c) => c[1]).at(-1);
    expect(context).toEqual(expect.objectContaining({ reference_subjects: 2, reference_subjects_matched: 1 }));
  });

  it('searches three listed subjects that have no evidence inside the same four queries', async () => {
    database([...FILLERS]);
    await ask('Compare the first, second and third issues.', { conversation_history: turnsFor(THREE_A) });
    expect(relevanceTiers()).toEqual([
      ['soweto', 'water', 'repairs'], ['mabopane', 'rail', 'delays'], ['tembisa', 'clinic', 'queues'],
      ['soweto', 'water'],
    ]);
  });
});

describe('a subject with many matching reports cannot crowd out the other', () => {
  /** Fourteen newer reports on the water repairs, each matching its terms and
   *  long enough that three of their excerpts would spend the whole excerpt
   *  budget: the order excerpts are allocated in decides who gets a passage. */
  const WATER_UPDATES = Array.from({ length: 14 }, (_, i) => article({
    id: `soweto-water-update-${i}`,
    title: `Soweto water repairs update ${i}`,
    source_name: 'The Witness',
    content: `An update on the Soweto water repairs: crews covered section ${i} of the network. `
      + 'Residents reported low pressure through the evening while the teams moved on. '.repeat(12),
    published_at: hoursAgo(3 + i), created_at: hoursAgo(3 + i),
  }));

  it.each(HISTORIES)('still delivers the rail passage, through %s history', async (_name, withHistory) => {
    database([FIRST_TARGET, SECOND_TARGET, ...WATER_UPDATES, ...FILLERS]);
    const second = deliveredPassages((await ask('What more about the Mabopane rail delays?')).system)
      .find((p) => p.url === SECOND_URL)!;
    const { system } = await ask('What more about both issues?', withHistory(turnsFor(ORDINAL_A), 'crowded'));
    expect(deliveredPassages(system).find((p) => p.url === SECOND_URL)).toEqual(second);
    expect(deliveredPassages(system).some((p) => p.url.startsWith('https://wire.example/soweto-water'))).toBe(true);
  });
});

describe('the boundaries the reference work already had still hold', () => {
  it('shares the 600-character allowance so a long first item cannot crowd out the second', async () => {
    const LONG_A = `The first issue is ${'w'.repeat(700)}. `
      + 'The second issue is the Mabopane rail delays [Rail Monitor].';
    const question = 'What more about both issues?';
    const { system } = await ask(question, { conversation_history: turnsFor(LONG_A) });
    const reference = queryOf().slice(0, -(question.length + 1));
    expect(reference.length).toBeLessThanOrEqual(600);
    expect(reference).toContain('second issue is the Mabopane rail delays [Rail Monitor].');
    expect(targetsIn(system).map((p) => p.url)).toEqual([SECOND_URL]);
  });

  it("never reads another tenant's list under the same session id", async () => {
    h.sessions.set('client-2|shared', turnsFor(ORDINAL_A));
    const question = 'What more about both issues?';
    const { system, user } = await ask(question, { session_id: 'shared' });
    expect(h.sessionReads).toEqual([{ client_id: 'client-1', session_id: 'shared' }]);
    expect(user).toBe(`user: ${question}`);
    expect(queryOf()).toBe(question);
    expect(targetsIn(system)).toEqual([]);
  });

  const CHUNK = 'The DA will transfer full title deeds to beneficiaries of state-subsidised housing within five years.';
  const DOC_HISTORY = [
    { role: 'user', content: 'What does the DA 2024 election manifesto say about housing?' },
    { role: 'assistant', content: 'The first commitment is title deeds for RDP homes. '
      + 'The second commitment is rental stock for municipalities.' },
  ];

  it('searches the knowledge base with both listed commitments and answers only from it', async () => {
    h.chunks = [{ source: 'DA 2024 Election Manifesto', content: CHUNK }];
    h.sessions.set('client-1|doc', DOC_HISTORY);
    const question = 'What more does the DA manifesto say about both of them?';
    const { system } = await ask(question, { session_id: 'doc' });
    expect(queryOf()).toBe('first commitment is title deeds for RDP homes. '
      + `second commitment is rental stock for municipalities. ${question} 2024`);
    expect(system).toContain('Answer only from KNOWLEDGE BASE EVIDENCE');
    expect(system).toContain(CHUNK);
    expect(deliveredPassages(system)).toEqual([]);
  });

  it('does not let a listing document answer make a comparison document-only', async () => {
    h.sessions.set('client-1|doc2', DOC_HISTORY);
    const { system } = await ask('Is the first issue worse than the second issue?', { session_id: 'doc2' });
    expect(system).not.toContain('Answer only from KNOWLEDGE BASE EVIDENCE');
    expect(system).toContain('CURRENT ARTICLES (');
  });

  it('keeps the usage lease first and reads the session once', async () => {
    h.sessions.set('client-1|lease', turnsFor(ORDINAL_A));
    await ask('Is the first issue worse than the second issue?', { session_id: 'lease' });
    expect(h.events).toEqual(['lease', 'read', 'release']);
  });
});

describe('both relevance legs account for failed and late queries', () => {
  const contextLog = () => vi.mocked(console.log).mock.calls
    .filter((c) => c[0] === '[agent/context] recent article count').map((c) => c[1]).at(-1);

  it('counts every failed query of the single ladder and still answers', async () => {
    h.relevanceFault = 'error';
    await ask('What more about the Soweto water repairs?');
    expect(relevanceTiers()).toEqual([['soweto', 'water', 'repairs'], ['soweto', 'water'], ['soweto']]);
    expect(contextLog()).toEqual(expect.objectContaining({
      relevance_queries: 3, relevance_query_errors: 3, relevance_matched: 0, relevance_timed_out: false,
    }));
  });

  it('reports the single ladder out of time once its deadline has passed', async () => {
    h.relevanceFault = 'slow';
    await ask('What more about the Soweto water pipes?');
    expect(relevanceTiers()).toEqual([['soweto', 'water', 'pipes']]);
    expect(contextLog()).toEqual(expect.objectContaining({ relevance_queries: 1, relevance_timed_out: true }));
  });

  it('counts every failed query of the per-subject leg and still answers', async () => {
    h.relevanceFault = 'error';
    await ask('What more about both issues?', { conversation_history: turnsFor(ORDINAL_A) });
    expect(relevanceTiers()).toEqual([
      ['soweto', 'water', 'repairs'], ['mabopane', 'rail', 'delays'], ['soweto', 'water'], ['mabopane', 'rail'],
    ]);
    expect(contextLog()).toEqual(expect.objectContaining({
      relevance_queries: 4, relevance_query_errors: 4, relevance_matched: 0,
      reference_subjects: 2, reference_subjects_matched: 0,
    }));
  });

  it('stops the per-subject leg at its deadline and says so', async () => {
    h.relevanceFault = 'slow';
    await ask('What more about both issues?', { conversation_history: turnsFor(ORDINAL_A) });
    // The first subject's query ran and the deadline then passed, so the
    // second subject was not searched for, and that is reported.
    expect(relevanceTiers()).toEqual([['soweto', 'water', 'repairs']]);
    expect(contextLog()).toEqual(expect.objectContaining({
      relevance_queries: 1, relevance_timed_out: true, reference_subjects: 2, reference_subjects_matched: 1,
    }));
  });
});
