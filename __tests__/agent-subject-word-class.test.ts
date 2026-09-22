import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { installNetworkTrap, makeSupabase, networkAttempts, type Corpus, type SynthArticle, type Ev } from './agent-eval/harness';

// ---------------------------------------------------------------------------
// A WORD'S CLASS DOES NOT DECIDE ITS FUNCTION, through the real chat route.
//
// Package L3 settled the framing rule by what a word can BE: interrogatives,
// auxiliaries, verbs and prepositions "cannot head a name", so while they led
// the text they were removed unconditionally. That premise is false of names:
//
//   "Beyond Zero funding"   -> searched for `zero funding`
//   "Think Tank funding"    -> searched for `tank funding`
//
// and with fourteen newer records about other subjects sharing what survived
// - "Net Zero funding", "Water Tank funding" - the named record was returned
// by every query, then dropped from the twelve kept rows, the selected
// articles and the delivered passages.
//
// The rule here takes its authority from POSITION first and only consults the
// word class where position leaves the question open:
//
//   * framing that hands the question on to a phrase of its own - "with THE
//     Soweto water repairs", "the latest ON THE ...", "the impact OF THE ..."
//     - is framing, wherever it sits;
//   * once a determiner or possessive has opened the subject's phrase, what
//     follows belongs to the subject: "the Beyond Zero funding", "the think
//     tank funding", "the latest Soweto water repairs";
//   * before any determiner, a question that OPENS with an interrogative or
//     auxiliary is a request construction, and its framing words are removed
//     up to the first word that could head a name.
//
// Extracted keywords keep being read against the subject the question named.
//
// Retrieval, evidence assembly, the session reader and the route's budgeting
// are real; auth, the usage lease, knowledge/PMG search, keyword extraction,
// writes and the provider are stubbed and recorded. Nothing here evaluates a
// generated answer, and nothing here establishes the live extractor's output.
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
  articleQueries: [] as Array<{ terms: string[]; ids: string[] }>,
  /** Every article the context selected, in order: the defect this file
   *  records is visible in what is SELECTED and delivered, not only in the
   *  queries' wording. */
  selectedArticles: [] as Array<{ url: string | null | undefined; title: string }>,
  /** What the mocked extractor returns, or null for its documented degraded
   *  path: the whole question, simplified. */
  keywords: null as ((question: string) => string) | null,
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
// The extractor is a provider call, so its output is mocked. `null` is its own
// documented degraded path (simplifyQuestion), which is what production falls
// back to whenever the call fails or returns nothing; the other outputs are
// shapes a model may return. None of this establishes what the live extractor
// returns for these questions.
vi.mock('@/lib/knowledge/extract-keywords', () => ({
  extractKeywords: async (q: string) => {
    h.extracts.push(q);
    return h.keywords?.(q) ?? q.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
  },
}));
vi.mock('@/lib/ai/agent-context', async (original) => {
  const actual = await original<typeof import('@/lib/ai/agent-context')>();
  return {
    ...actual,
    buildAgentContext: async (...args: Parameters<typeof actual.buildAgentContext>) => {
      const context = await actual.buildAgentContext(...args);
      h.selectedArticles = context.top_articles.map((a) => ({ url: a.url, title: a.title }));
      return context;
    },
    appendAgentSession: async () => ({ ok: true, stored: 2, created: true, duplicate: false }),
    updateClientPreferences: async () => {},
  };
});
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

const DECISIVE_WATER = 'the repair backlog reached 118 burst mains';
const WATER = article({
  id: 'soweto-water-repairs',
  title: 'Soweto water repairs enter a second month',
  source_name: 'The Witness',
  content: `Crews returned to Soweto on Monday. The municipality confirmed ${DECISIVE_WATER} across the `
    + 'southern reservoir zone, and said the repairs would continue into June.',
  published_at: hoursAgo(40), created_at: hoursAgo(40),
});
const DECISIVE_RAIL = 'the Mabopane line lost 42 peak services';
const RAIL = article({
  id: 'mabopane-rail-delays',
  title: 'Mabopane rail delays stretch into a third week',
  source_name: 'Rail Monitor',
  content: `Commuters faced a third week of disruption. PRASA confirmed ${DECISIVE_RAIL} during the `
    + 'morning window, and said the recovery plan would run to the end of the quarter.',
  published_at: hoursAgo(42), created_at: hoursAgo(42),
});
/** A subject whose own name contains a word that usually FRAMES a question.
 *  "link" must stay searchable here; discarding it globally would search for
 *  "the Gautrain" and lose what was asked about. */
const DECISIVE_GAUTRAIN = 'the Gautrain link upgrade slipped by eleven months';
const GAUTRAIN = article({
  id: 'gautrain-link-upgrade',
  title: 'Gautrain link upgrade slips to next year',
  source_name: 'Transport Brief',
  content: `The agency told the committee that ${DECISIVE_GAUTRAIN}, and that the Gautrain link would `
    + 'keep its interim timetable until the work is funded.',
  published_at: hoursAgo(39), created_at: hoursAgo(39),
});
/** A local-government question's record: it says "municipality", which the
 *  question does not, so package B's municipal tier is what reaches it. */
const DECISIVE_MBOMBELA = 'three reservoirs were running below a fifth of capacity';
const MBOMBELA = article({
  id: 'mbombela-water-crisis',
  title: 'Mbombela water crisis deepens as reservoirs drop',
  source_name: 'Lowvelder',
  content: `The municipality confirmed ${DECISIVE_MBOMBELA} in Mbombela, and councillors asked for a `
    + 'recovery plan before the next council sitting.',
  published_at: hoursAgo(44), created_at: hoursAgo(44),
  province_tags: ['mpumalanga'],
});

/** Newer, unrelated reporting: enough that the recency leg cannot reach any
 *  target on its own. */
const FILLERS = Array.from({ length: 60 }, (_, i) => article({
  id: `filler-${i}`,
  title: `Provincial briefing ${i}`,
  source_name: 'Filler Daily',
  content: `Treasury officials briefed reporters on the provincial outlook ${i}. `
    + 'Departments were told to expect tighter ceilings over the coming term.',
  published_at: hoursAgo(1 + i * 0.5), created_at: hoursAgo(1 + i * 0.5),
}));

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
  builder.then = (resolve: unknown, reject: unknown) =>
    then((value: { data?: Array<{ id: string }> }) => {
      record.ids = (value.data ?? []).map((row) => row.id);
      return (resolve as (v: unknown) => unknown)(value);
    }, reject);
  return builder;
}

const CORPUS = [WATER, RAIL, GAUTRAIN, MBOMBELA, ...FILLERS];

function database(articles: SynthArticle[] = CORPUS) {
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
  h.sessions.clear(); h.chunks = []; h.keywords = null;
  database();
});
afterEach(() => {
  expect(networkAttempts()).toEqual([]);
  vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks();
});

type SseEvent = { type: string; text?: string; tokens_used?: number };

async function send(message: string, extra: Record<string, unknown> = {}) {
  h.inputs = []; h.kbQueries = []; h.extracts = []; h.events = []; h.sessionReads = []; h.articleQueries = [];
  h.selectedArticles = [];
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

const urlOf = (a: SynthArticle) => `https://wire.example/${a.id}`;
const byUrl = (a: Passage, b: Passage) => a.url.localeCompare(b.url);
const passagesFor = (system: string, articles: SynthArticle[]) => {
  const wanted = new Set(articles.map(urlOf));
  return deliveredPassages(system).filter((p) => wanted.has(p.url)).sort(byUrl);
};
const relevanceQueries = () => h.articleQueries.filter((q) => q.terms.length > 0);
const relevanceTiers = () => relevanceQueries().map((q) => q.terms);
const queryOf = () => h.kbQueries[0]!.query;

/** The subject asked for plainly, in words the term builder already discards.
 *  This is the passage a framed question must deliver: same record, source,
 *  date and text. */
async function plainlyAsked(question: string, target: SynthArticle, decisive: string): Promise<Passage> {
  const passage = deliveredPassages((await ask(question)).system).find((p) => p.url === urlOf(target));
  expect(passage?.excerpt).toContain(decisive);
  return passage!;
}

const FRAMED = 'What is happening with the Soweto water repairs?';
const PLAIN = 'What more about the Soweto water repairs?';
const WATER_TIER = ['soweto', 'water', 'repairs'];

/** One record about the subject the request names, and fourteen newer records
 *  about OTHER subjects that share every word except the name's first one. The
 *  named record is older, so it wins a place only while the query still
 *  carries the word that identifies it. */
function namedCorpus(name: string, stem: string) {
  const target = article({
    id: 'named-target', title: name,
    content: `${name}: the named organisation confirmed the decision at its Tuesday meeting. `
      + 'The final vote was seventeen to three.',
    published_at: hoursAgo(44), created_at: hoursAgo(44),
  });
  const decoys = Array.from({ length: 14 }, (_, i) => article({
    id: `other-subject-${i}`, title: `${stem} bulletin ${i}`,
    content: `${stem}: this report concerns another organisation. `
      + 'Its committee postponed the decision to November.',
    published_at: hoursAgo(32 + i * 0.5), created_at: hoursAgo(32 + i * 0.5),
  }));
  database([target, ...decoys, ...FILLERS]);
  return { target, decoys };
}

const selectedUrls = () => h.selectedArticles.map((a) => a.url);

describe('a name that begins with a preposition or a verb keeps it', () => {
  // The four requests the independent review of package L3 reproduced, whole.
  const CASES = [
    { label: 'bare Beyond Zero',
      question: 'Beyond Zero funding', keywords: null,
      name: 'Beyond Zero funding', stem: 'Net Zero funding' },
    { label: 'framed Beyond Zero with clean extraction',
      question: 'What is happening with the Beyond Zero funding?', keywords: 'Beyond Zero funding',
      name: 'Beyond Zero funding', stem: 'Net Zero funding' },
    { label: 'bare Think Tank',
      question: 'Think Tank funding', keywords: null,
      name: 'Think Tank funding', stem: 'Water Tank funding' },
    { label: 'lowercase framed Think Tank with empty extraction',
      question: 'what is happening with the think tank funding?', keywords: '',
      name: 'Think Tank funding', stem: 'Water Tank funding' },
  ] as const;

  it.each(CASES)('$label', async (c) => {
    const { target, decoys } = namedCorpus(c.name, c.stem);
    h.keywords = c.keywords === null ? null : () => c.keywords!;
    const { system } = await ask(c.question);
    expect(queryOf()).toBe(c.question);
    expect(passagesFor(system, [target])).toHaveLength(1);
    expect(passagesFor(system, [target])[0]!.excerpt).toContain('seventeen to three');
    expect(selectedUrls()).toContain(urlOf(target));
    expect(passagesFor(system, decoys)).toEqual([]);
  });

  it('searches for the preposition that begins the name', async () => {
    namedCorpus('Beyond Zero funding', 'Net Zero funding');
    await ask('What is happening with the Beyond Zero funding?');
    expect(relevanceTiers()[0]).toEqual(['beyond', 'zero', 'funding']);
  });

  it('keeps it on a lower-case bare request', async () => {
    const { target, decoys } = namedCorpus('Beyond Zero funding', 'Net Zero funding');
    const { system } = await ask('beyond zero funding');
    expect(relevanceTiers()[0]).toEqual(['beyond', 'zero', 'funding']);
    expect(passagesFor(system, [target])[0]?.excerpt).toContain('seventeen to three');
    expect(passagesFor(system, decoys)).toEqual([]);
  });

  it('keeps it when extraction returns the name in upper case', async () => {
    const { target } = namedCorpus('Beyond Zero funding', 'Net Zero funding');
    h.keywords = () => 'BEYOND ZERO FUNDING';
    const { system } = await ask('What is happening with the Beyond Zero funding?');
    expect(relevanceTiers()[0]).toContain('beyond');
    expect(passagesFor(system, [target])[0]?.excerpt).toContain('seventeen to three');
  });

  it('keeps it on the degraded extraction path', async () => {
    const { target, decoys } = namedCorpus('Think Tank funding', 'Water Tank funding');
    const { system } = await ask('What is happening with the Think Tank funding?');
    expect(relevanceTiers()[0]).toContain('think');
    expect(passagesFor(system, [target])[0]?.excerpt).toContain('seventeen to three');
    expect(passagesFor(system, decoys)).toEqual([]);
  });

  it('keeps it when extraction returns the subject cleanly', async () => {
    const { target } = namedCorpus('Think Tank funding', 'Water Tank funding');
    h.keywords = () => 'Think Tank funding';
    const { system } = await ask('what is happening with the think tank funding?');
    expect(relevanceTiers()[0]).toEqual(['think', 'tank', 'funding']);
    expect(passagesFor(system, [target])[0]?.excerpt).toContain('seventeen to three');
  });
});

describe('the earlier reviews’ names are still kept', () => {
  it('keeps a name whose first two words both frame', async () => {
    const { target, decoys } = namedCorpus('News Update Africa closure', 'Update Africa closure');
    const { system } = await ask('News Update Africa closure');
    expect(relevanceTiers()[0]).toEqual(['news', 'update', 'africa', 'closure']);
    expect(passagesFor(system, [target])[0]?.excerpt).toContain('seventeen to three');
    expect(passagesFor(system, decoys)).toEqual([]);
  });

  it('keeps a lower-case name reached without a determiner', async () => {
    const { target, decoys } = namedCorpus('News Cafe Sandton closure', 'Sandton cafe closure');
    const { system } = await ask('what is happening with news cafe sandton closure?');
    expect(relevanceTiers()[0]).toContain('news');
    expect(passagesFor(system, [target])[0]?.excerpt).toContain('seventeen to three');
    expect(passagesFor(system, decoys)).toEqual([]);
  });

  it('keeps a name behind a determiner', async () => {
    const { target } = namedCorpus('Impact Trust funding', 'Community Trust funding');
    const { system } = await ask('What is happening with the Impact Trust funding?');
    expect(relevanceTiers()[0]).toEqual(['impact', 'trust', 'funding']);
    expect(passagesFor(system, [target])[0]?.excerpt).toContain('seventeen to three');
  });
});

describe('framing is still removed where the request shows it is framing', () => {
  it('removes a frame that hands the question on to the subject', async () => {
    const plain = await plainlyAsked(PLAIN, WATER, DECISIVE_WATER);
    const { system } = await ask(FRAMED);
    expect(relevanceTiers()).toEqual([WATER_TIER]);
    expect(passagesFor(system, [WATER])).toEqual([plain]);
  });

  it('removes a request opening that reaches the subject without a determiner', async () => {
    const plain = await plainlyAsked(PLAIN, WATER, DECISIVE_WATER);
    const { system } = await ask('What is happening regarding Soweto water repairs?');
    expect(relevanceTiers()).toEqual([WATER_TIER]);
    expect(passagesFor(system, [WATER])).toEqual([plain]);
  });

  it('removes a naming word where the framing hands over', async () => {
    const plain = await plainlyAsked(PLAIN, WATER, DECISIVE_WATER);
    const { system } = await ask('What is the latest on the Soweto water repairs?');
    expect(relevanceTiers()).toEqual([WATER_TIER]);
    expect(passagesFor(system, [WATER])).toEqual([plain]);
  });

  it('removes framing introduced by a phrase opener', async () => {
    const { system } = await ask('Any news on the Gautrain link?');
    expect(relevanceTiers()).toEqual([['gautrain', 'link']]);
    expect(passagesFor(system, [GAUTRAIN])[0]?.excerpt).toContain(DECISIVE_GAUTRAIN);
  });

  it('removes a naming word that hands over through "of the"', async () => {
    const { system } = await ask('What is the impact of the Gautrain link?');
    expect(relevanceTiers()).toEqual([['gautrain', 'link']]);
    expect(passagesFor(system, [GAUTRAIN])[0]?.excerpt).toContain(DECISIVE_GAUTRAIN);
  });

  it('removes framing the extractor invented, against the question it came from', async () => {
    const plain = await plainlyAsked(PLAIN, WATER, DECISIVE_WATER);
    h.keywords = () => 'latest news Soweto water repairs';
    const { system } = await ask(FRAMED);
    expect(relevanceTiers()).toEqual([WATER_TIER]);
    expect(passagesFor(system, [WATER])).toEqual([plain]);
  });

  it('removes framing the extractor invented in title case', async () => {
    const plain = await plainlyAsked(PLAIN, WATER, DECISIVE_WATER);
    h.keywords = () => 'Latest News Soweto Water Repairs';
    const { system } = await ask(FRAMED);
    expect(relevanceTiers()).toEqual([WATER_TIER]);
    expect(passagesFor(system, [WATER])).toEqual([plain]);
  });

  it("keeps package L's searchable-opener repair", async () => {
    const plain = await plainlyAsked(PLAIN, WATER, DECISIVE_WATER);
    const { system } = await ask('What is happening with another Soweto water outage?');
    expect(relevanceTiers()).toEqual([['soweto', 'water', 'outage'], ['soweto', 'water']]);
    expect(passagesFor(system, [WATER])).toEqual([plain]);
  });

  it("keeps package L's framing word inside a subject", async () => {
    const { system } = await ask('What is happening with the Gautrain link?');
    expect(relevanceTiers()).toEqual([['gautrain', 'link']]);
    expect(passagesFor(system, [GAUTRAIN])[0]?.excerpt).toContain(DECISIVE_GAUTRAIN);
  });
});

describe('what this rule still does not decide', () => {
  it('RECORDS A LIMIT: a naming word between a determiner and the subject is kept', async () => {
    const { system } = await ask('the latest Soweto water repairs');
    expect(relevanceTiers()[0]).toEqual(['latest', 'soweto', 'water', 'repairs']);
    expect(passagesFor(system, [WATER])).toEqual([]);
  });

  it('RECORDS A LIMIT: a request opening still reaches a name with no determiner', async () => {
    // "what is happening with beyond zero funding?" has exactly the shape of
    // "What is happening regarding Soweto water repairs?": a request opening,
    // no determiner to mark where the subject starts, and a preposition
    // immediately before it. The word is removed, and the named record loses
    // its place to the other subjects. Written with a determiner - the form
    // the review measured - or asked bare, the name is kept.
    const { target, decoys } = namedCorpus('Beyond Zero funding', 'Net Zero funding');
    const { system } = await ask('what is happening with beyond zero funding?');
    expect(relevanceTiers()[0]).not.toContain('beyond');
    expect(passagesFor(system, [target])).toEqual([]);
    expect(passagesFor(system, decoys).length).toBeGreaterThan(0);
  });

  it('RECORDS A LIMIT: a subject too thin to search for is left as it was', async () => {
    const { system } = await ask('What is happening with Eskom?');
    expect(relevanceTiers()).toEqual([['happening', 'eskom'], ['happening']]);
    expect(passagesFor(system, [WATER, GAUTRAIN, MBOMBELA, RAIL])).toEqual([]);
  });
});

describe('the boundaries the earlier packages set still hold', () => {
  it('still runs the municipal tier first for a local-government question', async () => {
    const { system } = await ask('What are councillors saying about the Mbombela water crisis?');
    expect(relevanceTiers()[0]).toEqual(['municipal']);
    expect(passagesFor(system, [MBOMBELA])[0]?.excerpt).toContain(DECISIVE_MBOMBELA);
  });

  it('still splits two named subjects and searches for each', async () => {
    const { system } = await ask('What is happening with the Soweto water repairs and the Mabopane rail delays?');
    expect(relevanceTiers()).toEqual([WATER_TIER, ['mabopane', 'rail', 'delays']]);
    expect(passagesFor(system, [WATER, RAIL]).map((p) => p.url)).toEqual([urlOf(RAIL), urlOf(WATER)].sort());
  });

  it('still searches a resolved reference with the conversation it resolved from', async () => {
    const turns: Turn[] = [
      { role: 'user', content: 'Which service delivery issues are being reported?' },
      { role: 'assistant', content: 'The Soweto water repairs entered a second month [The Witness].' },
    ];
    const { system } = await ask('What is happening with it?', { conversation_history: turns });
    expect(relevanceTiers()).toEqual([
      ['soweto', 'water', 'repairs', 'entered', 'month', 'witness'], WATER_TIER,
    ]);
    expect(passagesFor(system, [WATER])[0]?.excerpt).toContain(DECISIVE_WATER);
  });

  it("never reads another tenant's session for a named-subject question", async () => {
    const { target } = namedCorpus('Beyond Zero funding', 'Net Zero funding');
    h.sessions.set('client-2|shared', [
      { role: 'user', content: 'Which issues are being reported?' },
      { role: 'assistant', content: 'The Mabopane rail delays stretched into a third week [Rail Monitor].' },
    ]);
    const question = 'What is happening with the Beyond Zero funding?';
    const { system, user } = await ask(question, { session_id: 'shared' });
    expect(h.sessionReads).toEqual([{ client_id: 'client-1', session_id: 'shared' }]);
    expect(user).toBe(`user: ${question}`);
    expect(system).not.toContain('Mabopane rail delays stretched');
    expect(passagesFor(system, [target])[0]?.excerpt).toContain('seventeen to three');
  });

  it('keeps a document question answerable only from the knowledge base', async () => {
    const CHUNK = 'The DA will transfer full title deeds to beneficiaries of state-subsidised housing within five years.';
    h.chunks = [{ source: 'DA 2024 Election Manifesto', content: CHUNK }];
    const question = 'What is happening with the Beyond Zero commitment in the DA manifesto?';
    const { system } = await ask(question);
    expect(queryOf()).toBe(question);
    expect(system).toContain('Answer only from KNOWLEDGE BASE EVIDENCE');
    expect(system).toContain(CHUNK);
    expect(deliveredPassages(system)).toEqual([]);
  });

  it('keeps one extraction, one knowledge search, the query cap and the lease first', async () => {
    namedCorpus('Beyond Zero funding', 'Net Zero funding');
    await ask('What is happening with the Beyond Zero funding?');
    expect(h.extracts).toHaveLength(1);
    expect(h.kbQueries).toHaveLength(1);
    expect(relevanceTiers().length).toBeLessThanOrEqual(4);
    expect(h.events).toEqual(['lease', 'release']);
  });
});
