import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { installNetworkTrap, makeSupabase, networkAttempts, type Corpus, type SynthArticle, type Ev } from './agent-eval/harness';

// ---------------------------------------------------------------------------
// TWO NAMED SUBJECTS WITHOUT A COMPARISON WORD, through the real chat route.
//
// "What is happening with the Soweto water repairs and the Mabopane rail
// delays?" and "What is the link between ... and ...?" delivered NEITHER
// subject's passage. Two causes, measured separately:
//
//   1. The question's own words led the relevance terms. Every tier of the
//      ladder is a conjunction of the leading terms, and no article contains
//      "happening", "link" or "between", so all four tiers returned nothing.
//      This empties a ONE-subject question too - see the check that records
//      that, which this package does not repair.
//   2. Neither subject was searched for on its own: package J only split a
//      question that said it was comparing.
//
// A subject is now the noun phrase beside the separator, so framing words
// cannot enter its terms, and "and"/"or" may separate subjects under guards
// that keep compound names and continuing phrases whole.
//
// A RELATIONSHIP question is treated differently from an update about both
// subjects: passages about each subject are not evidence of a link, so a
// record covering BOTH is searched for first. Retrieval reports whether one
// was found; it does not decide whether a relationship exists.
//
// Retrieval, evidence assembly, the session reader, the resolver and the
// route's budgeting are real; auth, the usage lease, knowledge/PMG search,
// keyword extraction, writes and the provider are stubbed and recorded.
// Nothing here evaluates a generated answer.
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
const UNRELATED: Turn[] = [
  { role: 'user', content: 'What did the Treasury say about the provincial budget?' },
  { role: 'assistant', content: 'Treasury officials briefed reporters on tighter ceilings [Filler Daily].' },
];
const turnsFor = (answer: string): Turn[] => [
  { role: 'user', content: PRIOR_Q },
  { role: 'assistant', content: answer },
];

/** Both ways history reaches the route; neither may change what a
 *  self-contained question retrieves. */
const HISTORIES: Array<[string, (turns: Turn[], id: string) => Record<string, unknown>]> = [
  ['stored', (turns, id) => { h.sessions.set(`client-1|${id}`, turns); return { session_id: id }; }],
  ['browser', (turns) => ({ conversation_history: turns })],
];

const NAMED_PAIR = 'How do the Soweto water repairs compare with the Mabopane rail delays?';
const WATER_TIER = ['soweto', 'water', 'repairs'];
const RAIL_TIER = ['mabopane', 'rail', 'delays'];
const UNIDENTIFIED = "I can't tell which one you mean from our conversation. "
  + "Please name it, and I'll look up the right information.";

const contextLog = () => vi.mocked(console.log).mock.calls
  .filter((c) => c[0] === '[agent/context] recent article count').map((c) => c[1]).at(-1) as Record<string, unknown>;


/** A record that covers BOTH subjects: the only kind that can answer a
 *  question about a link between them. */
const DECISIVE_JOINT = 'the same contractor missed both maintenance rosters';
const JOINT_TARGET = article({
  id: 'provincial-report-both',
  title: 'Provincial report ties Soweto water repairs to Mabopane rail delays',
  source_name: 'Provincial Monitor',
  content: `A provincial report found ${DECISIVE_JOINT}, and said the Soweto water repairs and the `
    + 'Mabopane rail delays were signed off by the same department in the same quarter.',
  published_at: hoursAgo(38), created_at: hoursAgo(38),
});
const JOINT_URL = 'https://wire.example/provincial-report-both';

const UPDATES = 'What is happening with the Soweto water repairs and the Mabopane rail delays?';
const LINK = 'What is the link between the Soweto water repairs and the Mabopane rail delays?';
/** The tiers a relationship question runs first: both subjects' leading terms
 *  interleaved, so every tier carries both. */
const BOTH_TIER = ['soweto', 'mabopane', 'water'];


describe('an update about two named subjects retrieves each of them', () => {
  const REQUESTS = [
    ['both subjects', UPDATES, [WATER_TIER, RAIL_TIER]],
    ['reversed order', 'What is happening with the Mabopane rail delays and the Soweto water repairs?', [RAIL_TIER, WATER_TIER]],
    ['"or" between them', 'What is happening with the Soweto water repairs or the Mabopane rail delays?', [WATER_TIER, RAIL_TIER]],
  ] as const;

  it.each(REQUESTS)('%s', async (_label, question, tiers) => {
    const { first, second } = await namedPassages();
    const { system, user } = await ask(question);
    expect(queryOf()).toBe(question);
    expect(h.extracts).toEqual([question]);
    expect(user).toBe(`user: ${question}`);
    expect(relevanceTiers()).toEqual(tiers);
    expect(targetsIn(system)).toEqual([second, first].sort(byUrl));
    expect(contextLog()).toEqual(expect.objectContaining({
      compared_subjects: 2, relationship_requested: false, relationship_matched: false,
    }));
  });

  it('separates subjects named with possessives', async () => {
    const question = "What is happening with Eskom's load shedding and Transnet's rail delays?";
    await ask(question);
    expect(relevanceTiers()).toEqual([
      ['eskom', 'load', 'shedding'], ['transnet', 'rail', 'delays'],
      ['eskom', 'load'], ['transnet', 'rail'],
    ]);
    expect(contextLog()).toEqual(expect.objectContaining({ compared_subjects: 2 }));
  });

  it.each(HISTORIES)('retrieves on the question alone beside unrelated %s history', async (name, withHistory) => {
    const { first, second } = await namedPassages();
    const { system } = await ask(UPDATES, withHistory(UNRELATED, 'unrelated'));
    expect(queryOf()).toBe(UPDATES);
    expect(relevanceTiers()).toEqual([WATER_TIER, RAIL_TIER]);
    expect(targetsIn(system)).toEqual([second, first].sort(byUrl));
    if (name === 'stored') expect(h.sessionReads).toEqual([{ client_id: 'client-1', session_id: 'unrelated' }]);
  });

  it('delivers the quieter subject beside one with many more records', async () => {
    const WATER_UPDATES = Array.from({ length: 14 }, (_, i) => article({
      id: `soweto-water-update-${i}`,
      title: `Soweto water repairs update ${i}`,
      source_name: 'The Witness',
      content: `An update on the Soweto water repairs: crews covered section ${i} of the network. `
        + 'Residents reported low pressure through the evening while the teams moved on. '.repeat(12),
      published_at: hoursAgo(3 + i), created_at: hoursAgo(3 + i),
    }));
    database([FIRST_TARGET, SECOND_TARGET, ...WATER_UPDATES, ...FILLERS]);
    const second = deliveredPassages((await ask('What more about the Mabopane rail delays?')).system)
      .find((p) => p.url === SECOND_URL)!;
    const { system } = await ask(UPDATES);
    expect(deliveredPassages(system).find((p) => p.url === SECOND_URL)).toEqual(second);
    expect(deliveredPassages(system).some((p) => p.url.startsWith('https://wire.example/soweto-water'))).toBe(true);
  });

  it('delivers nothing in place of a subject with no record', async () => {
    database([FIRST_TARGET, ...FILLERS]);
    const first = deliveredPassages((await ask('What more about the Soweto water repairs?')).system)
      .find((p) => p.url === FIRST_URL)!;
    const { system } = await ask(UPDATES);
    // The rail subject was searched for, twice, and simply has no record.
    expect(relevanceTiers()).toEqual([WATER_TIER, RAIL_TIER, ['mabopane', 'rail']]);
    expect(targetsIn(system)).toEqual([first]);
    expect(deliveredPassages(system).map((p) => p.source)).not.toContain('Rail Monitor');
    expect(contextLog()).toEqual(expect.objectContaining({ compared_subjects: 2, reference_subjects_matched: 1 }));
  });
});

describe('a question about a relationship is answered from a record covering both', () => {
  const RELATIONSHIP_FORMS = [
    ['link between', LINK],
    ['relationship between', 'What is the relationship between the Soweto water repairs and the Mabopane rail delays?'],
    ['related to', 'How are the Soweto water repairs related to the Mabopane rail delays?'],
    ['connection between', 'What is the connection between the Soweto water repairs and the Mabopane rail delays?'],
  ] as const;

  it.each(RELATIONSHIP_FORMS)('%s: searches for a record covering both, first', async (_label, question) => {
    database([FIRST_TARGET, SECOND_TARGET, JOINT_TARGET, ...FILLERS]);
    const { system } = await ask(question);
    expect(queryOf()).toBe(question);
    // The first query carries BOTH subjects' terms; the per-subject queries follow.
    expect(relevanceTiers()[0]).toEqual(BOTH_TIER);
    expect(relevanceTiers().length).toBeLessThanOrEqual(4);
    // The record covering both, by its own text, source and date.
    const joint = deliveredPassages(system).find((p) => p.url === JOINT_URL);
    expect(joint).toBeDefined();
    expect(joint!.source).toBe('Provincial Monitor');
    expect(joint!.date).toBe(hoursAgo(38));
    expect(joint!.excerpt).toContain(DECISIVE_JOINT);
    expect(contextLog()).toEqual(expect.objectContaining({
      relationship_requested: true, relationship_matched: true, compared_subjects: 2,
    }));
  });

  it('reports no record covering both when there is none, and invents nothing', async () => {
    const { first, second } = await namedPassages();
    const { system } = await ask(LINK);
    // Both subjects are still searched for, and both are still reported -
    // but nothing here covers the two together.
    expect(relevanceTiers()).toEqual([BOTH_TIER, WATER_TIER, RAIL_TIER, ['soweto', 'mabopane']]);
    expect(targetsIn(system)).toEqual([second, first].sort(byUrl));
    expect(deliveredPassages(system).find((p) => p.url === JOINT_URL)).toBeUndefined();
    expect(contextLog()).toEqual(expect.objectContaining({
      relationship_requested: true, relationship_matched: false,
    }));
  });

  it('does not take an earlier answer claiming a link as evidence of one', async () => {
    h.sessions.set('client-1|claimed', [
      { role: 'user', content: 'Are these connected?' },
      { role: 'assistant', content: 'The Soweto water repairs and the Mabopane rail delays share one contractor.' },
    ]);
    const { system } = await ask(LINK, { session_id: 'claimed' });
    expect(deliveredPassages(system).find((p) => p.url === JOINT_URL)).toBeUndefined();
    expect(system).not.toContain('share one contractor');
    expect(contextLog()).toEqual(expect.objectContaining({ relationship_matched: false }));
  });

  it('does not report a relationship for an update about both subjects', async () => {
    database([FIRST_TARGET, SECOND_TARGET, JOINT_TARGET, ...FILLERS]);
    await ask(UPDATES);
    expect(relevanceTiers()).toEqual([WATER_TIER, RAIL_TIER]);
    expect(contextLog()).toEqual(expect.objectContaining({ relationship_requested: false }));
  });
});

describe('a question that does not clearly name two subjects is left whole', () => {
  const UNCHANGED = [
    ['one subject', 'What more about the Soweto water repairs?',
      [['soweto', 'water', 'repairs']], ['first']],
    // A compound name: its own "and" is not a separator.
    // Package N asks for the topic this question introduces with "about the"
    // once the tighter tiers find nothing, so the Soweto record it names is
    // delivered. The compound name is still not split: compared_subjects is 0.
    ['a compound name', 'What did the Department of Water and Sanitation say about the Soweto water repairs?',
      [['department', 'water', 'sanitation', 'soweto', 'repairs'], ['department', 'water', 'sanitation'],
        ['soweto', 'water', 'repairs']], ['first']],
    // The words after "and" continue the phrase rather than opening one.
    ['a continuing phrase', 'What is happening with the Johannesburg water and sanitation crisis?',
      [['johannesburg', 'water', 'sanitation', 'crisis'], ['johannesburg', 'water', 'sanitation'],
        ['johannesburg', 'water'], ['johannesburg']], []],
    // One subject's own list: "2027 Grade 1 and Grade 8 places". Splitting
    // here searches for two things nobody asked about, and an existing
    // retrieval check caught exactly that while this package was being built.
    ['a list inside one subject',
      'How many applications did the Gauteng Education Department receive for 2027 Grade 1 and Grade 8 places?',
      [['applications', 'gauteng', 'education', 'department', 'receive', '2027'],
        ['applications', 'gauteng', 'education'], ['applications', 'gauteng'], ['applications']], []],
    // "between ... and" naming people, where neither side is searchable alone.
    // "mayor" also makes this a local-government question, so B's municipal
    // tier runs first and reaches the water record on its own word
    // ("municipality") - all unchanged by this package.
    // "between" stays: package L removes only the frame LEADING the question,
    // never a framing word inside the phrase the question names.
    ['a meeting between two people', 'What happened at the meeting between the mayor and the premier?',
      [['municipal'], ['meeting', 'between', 'mayor', 'premier'],
        ['meeting', 'between', 'mayor'], ['meeting', 'between']], ['first']],
  ] as const;

  it.each(UNCHANGED)('%s', async (_label, question, tiers, targets) => {
    const { first, second } = await namedPassages();
    const passages = { first, second };
    const { system } = await ask(question);
    expect(queryOf()).toBe(question);
    expect(relevanceTiers()).toEqual(tiers);
    expect(targetsIn(system)).toEqual(targets.map((t) => passages[t]));
    expect(contextLog()).toEqual(expect.objectContaining({ compared_subjects: 0 }));
  });

  it('finds one named subject behind a question word', async () => {
    // Package K recorded this as an unrepaired defect: "happening" led every
    // tier, no article contains it, and a question naming ONE subject returned
    // nothing while "What more about ...?" - the same subject, framed with
    // words the term builder already discards - delivered it. Package L reads
    // the frame off the front of the search text, so both questions now run
    // the subject's own terms. See agent-single-subject-framing.test.ts.
    const { first } = await namedPassages();
    const { system } = await ask('What is happening with the Soweto water repairs?');
    expect(relevanceTiers()).toEqual([WATER_TIER]);
    expect(targetsIn(system)).toEqual([first]);
  });
});

describe('the boundaries the earlier packages set still hold', () => {
  it('still searches J comparison forms for each subject', async () => {
    const { first, second } = await namedPassages();
    const { system } = await ask(NAMED_PAIR);
    expect(relevanceTiers()).toEqual([WATER_TIER, RAIL_TIER]);
    expect(targetsIn(system)).toEqual([second, first].sort(byUrl));
  });

  it('still selects listed subjects from the conversation, not from the question', async () => {
    const { first, second } = await namedPassages();
    const { system } = await ask('Is the first issue worse than the second issue?', { conversation_history: turnsFor(ORDINAL_A) });
    expect(queryOf()).toBe('first issue is the Soweto water repairs [The Witness]. '
      + 'second issue is the Mabopane rail delays [Rail Monitor]. Is the first issue worse than the second issue?');
    expect(targetsIn(system)).toEqual([second, first].sort(byUrl));
    expect(contextLog()).toEqual(expect.objectContaining({ reference_subjects: 2, compared_subjects: 0 }));
  });

  it('still asks which one is meant by an unresolved single position', async () => {
    const { events } = await send('What more about the last issue?', { conversation_history: turnsFor(ORDINAL_A) });
    expect(deliveredText(events)).toBe(UNIDENTIFIED);
    expect(h.kbQueries).toEqual([]);
    expect(h.inputs).toEqual([]);
  });

  it('keeps a two-subject document request answerable only from the knowledge base', async () => {
    const CHUNK = 'The DA will transfer full title deeds to beneficiaries of state-subsidised housing within five years.';
    h.chunks = [{ source: 'DA 2024 Election Manifesto', content: CHUNK }];
    const question = 'What does the DA manifesto say about the title deeds commitment and the rental stock commitment?';
    const { system } = await ask(question);
    expect(queryOf()).toBe(question);
    expect(system).toContain('Answer only from KNOWLEDGE BASE EVIDENCE');
    expect(system).toContain(CHUNK);
    expect(deliveredPassages(system)).toEqual([]);
  });

  it("never reads another tenant's session for a two-subject question", async () => {
    h.sessions.set('client-2|shared', turnsFor(ORDINAL_A));
    const { first, second } = await namedPassages();
    const { system, user } = await ask(UPDATES, { session_id: 'shared' });
    expect(h.sessionReads).toEqual([{ client_id: 'client-1', session_id: 'shared' }]);
    expect(user).toBe(`user: ${UPDATES}`);
    expect(system).not.toContain('first issue is the Soweto water repairs');
    expect(targetsIn(system)).toEqual([second, first].sort(byUrl));
  });

  it('keeps one extraction, one knowledge search and the lease first', async () => {
    await ask(LINK);
    expect(h.extracts).toHaveLength(1);
    expect(h.kbQueries).toHaveLength(1);
    expect(relevanceTiers().length).toBeLessThanOrEqual(4);
    expect(h.events).toEqual(['lease', 'release']);
  });
});
