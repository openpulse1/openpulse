import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { installNetworkTrap, makeSupabase, networkAttempts, type Corpus, type SynthArticle, type Ev } from './agent-eval/harness';

// ---------------------------------------------------------------------------
// A QUESTION'S OWN FRAMING MUST NOT BE SEARCHED FOR, through the real chat
// route.
//
// Every tier of the relevance ladder is a conjunction of the LEADING terms,
// and the ladder relaxes by dropping trailing ones. A framing word at the head
// of that list therefore sits in every tier, and no article contains it:
//
//   "What is happening with the Soweto water repairs?"
//     -> happening soweto water repairs / happening soweto water /
//        happening soweto / happening  -> no rows at all, no passage delivered
//   "What more about the Soweto water repairs?"   (same subject)
//     -> soweto water repairs -> the record, from the first tier
//
// The difference is only that "more" and "about" are already discarded by the
// term builder and "happening" is not. The keyword extractor does not protect
// against this: its documented degraded path returns the whole question, and
// its model output is free text that can lead with "latest news" just as
// easily. Both sources are measured here with the extractor mocked.
//
// The repair removes the frame LEADING the search text only. A framing word
// inside the phrase the question names - "the Gautrain link" - is part of the
// subject and is kept.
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
const contextLog = () => vi.mocked(console.log).mock.calls
  .filter((c) => c[0] === '[agent/context] recent article count').map((c) => c[1]).at(-1) as Record<string, unknown>;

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

describe('a question about one named subject, behind its framing words', () => {
  it('searches for the subject, not for the question', async () => {
    const plain = await plainlyAsked(PLAIN, WATER, DECISIVE_WATER);
    const { system } = await ask(FRAMED);
    // One query, the subject's own terms, returning the subject's record.
    expect(relevanceQueries()).toEqual([{ terms: WATER_TIER, ids: [WATER.id] }]);
    expect(passagesFor(system, [WATER])).toEqual([plain]);
  });

  it('never carries a framing word into any article query', async () => {
    await ask(FRAMED);
    const framing = ['what', 'is', 'happening', 'with'];
    for (const tier of relevanceTiers()) {
      for (const word of framing) expect(tier).not.toContain(word);
    }
  });

  it('asks the knowledge base the question as it was asked', async () => {
    await ask(FRAMED);
    expect(queryOf()).toBe(FRAMED);
    expect(h.extracts).toEqual([FRAMED]);
  });

  it('reads a possessive subject', async () => {
    const plain = await plainlyAsked(PLAIN, WATER, DECISIVE_WATER);
    const { system } = await ask("What is happening with Soweto's water repairs?");
    expect(relevanceTiers()).toEqual([WATER_TIER]);
    expect(passagesFor(system, [WATER])).toEqual([plain]);
  });

  it('reads a subject named through a preposition', async () => {
    const plain = await plainlyAsked(PLAIN, WATER, DECISIVE_WATER);
    const { system } = await ask('What is happening with the water repairs in Soweto?');
    expect(relevanceTiers()).toEqual([['water', 'repairs', 'soweto']]);
    expect(passagesFor(system, [WATER])).toEqual([plain]);
  });
});

describe('framing words that belong to the subject are kept', () => {
  it('searches for "the Gautrain link" with its own word', async () => {
    const { system } = await ask('What is happening with the Gautrain link?');
    expect(relevanceQueries()).toEqual([{ terms: ['gautrain', 'link'], ids: [GAUTRAIN.id] }]);
    expect(passagesFor(system, [GAUTRAIN])[0]?.excerpt).toContain(DECISIVE_GAUTRAIN);
  });

  it('keeps it when the frame reaches further into the question', async () => {
    const { system } = await ask('What is the impact of the Gautrain link?');
    expect(relevanceTiers()).toEqual([['gautrain', 'link']]);
    expect(passagesFor(system, [GAUTRAIN])[0]?.excerpt).toContain(DECISIVE_GAUTRAIN);
  });

  it('passes over the determiners that open the phrase', async () => {
    const { system } = await ask('Any news on the Gautrain link?');
    expect(relevanceTiers()).toEqual([['gautrain', 'link']]);
    expect(passagesFor(system, [GAUTRAIN])[0]?.excerpt).toContain(DECISIVE_GAUTRAIN);
  });

  it('does not let an opener that IS searchable lead the tiers', async () => {
    // "another" opens the phrase, is long enough to become a term, and appears
    // in no article: leaving it at the head put it in every tier and returned
    // nothing, exactly as "happening" did.
    const plain = await plainlyAsked(PLAIN, WATER, DECISIVE_WATER);
    const { system } = await ask('What is happening with another Soweto water outage?');
    expect(relevanceTiers()).toEqual([['soweto', 'water', 'outage'], ['soweto', 'water']]);
    expect(passagesFor(system, [WATER])).toEqual([plain]);
  });
});

describe('what the extractor returns cannot reintroduce the frame', () => {
  // Each mocked output is a shape the extractor may produce. None of these
  // establishes what the live extractor returns.
  const OUTPUTS: Array<[string, ((q: string) => string) | null]> = [
    ['its degraded path: the whole question', null],
    ['the subject alone', () => 'Soweto water repairs'],
    ['keywords led by framing', () => 'latest news Soweto water repairs'],
    ['nothing at all', () => ''],
  ];

  it.each(OUTPUTS)('%s', async (_label, keywords) => {
    const plain = await plainlyAsked(PLAIN, WATER, DECISIVE_WATER);
    h.keywords = keywords;
    const { system } = await ask(FRAMED);
    expect(relevanceTiers()).toEqual([WATER_TIER]);
    expect(passagesFor(system, [WATER])).toEqual([plain]);
  });
});

describe('the search text is left exactly as it was when nothing frames it', () => {
  it('leaves a question whose first word names something', async () => {
    // "service delivery" also makes this a local-government question, so B's
    // municipal tier runs first and takes one of the four query slots.
    await ask('Which service delivery issues are being reported?');
    expect(relevanceTiers()).toEqual([
      ['municipal'], ['service', 'delivery', 'issues', 'reported'],
      ['service', 'delivery', 'issues'], ['service', 'delivery'],
    ]);
  });

  it('leaves a question that frames a subject too thin to search for', async () => {
    // "the Gautrain" alone is one searchable term, fewer than the ladder's
    // minimum, so the question is searched exactly as it was - and, as before
    // this package, finds nothing. A documented limit, not a repair.
    const { system } = await ask('What is happening with Eskom?');
    expect(relevanceTiers()).toEqual([['happening', 'eskom'], ['happening']]);
    expect(deliveredPassages(system).every((p) => p.url.includes('filler'))).toBe(true);
  });

  it('runs no term search at all for a question that is nothing but framing', async () => {
    // Left exactly as it was, which is one searchable term - fewer than the
    // ladder's minimum - so the relevance leg does not run and the request
    // falls back to recent articles. Unchanged by this package.
    const { system } = await ask('What is happening?');
    expect(relevanceTiers()).toEqual([]);
    expect(deliveredPassages(system).length).toBeGreaterThan(0);
  });
});

describe('the boundaries the earlier packages set still hold', () => {
  it('still splits two named subjects and searches for each', async () => {
    const { system } = await ask('What is happening with the Soweto water repairs and the Mabopane rail delays?');
    expect(relevanceTiers()).toEqual([WATER_TIER, ['mabopane', 'rail', 'delays']]);
    expect(passagesFor(system, [WATER, RAIL]).map((p) => p.url)).toEqual([urlOf(RAIL), urlOf(WATER)].sort());
  });

  it('still runs the covering search for a relationship question', async () => {
    const { system } = await ask('What is the relationship between the Soweto water repairs and the Mabopane rail delays?');
    expect(relevanceTiers()).toEqual([
      ['soweto', 'mabopane', 'water'], WATER_TIER, ['mabopane', 'rail', 'delays'], ['soweto', 'mabopane'],
    ]);
    expect(contextLog()).toEqual(expect.objectContaining({
      relationship_requested: true, covering_searched: true, relationship_matched: false,
    }));
    expect(passagesFor(system, [WATER, RAIL]).map((p) => p.url)).toEqual([urlOf(RAIL), urlOf(WATER)].sort());
  });

  it('still runs the municipal tier first for a local-government question', async () => {
    const { system } = await ask('What are councillors saying about the Mbombela water crisis?');
    expect(relevanceTiers()[0]).toEqual(['municipal']);
    expect(passagesFor(system, [MBOMBELA])[0]?.excerpt).toContain(DECISIVE_MBOMBELA);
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

  it("never reads another tenant's session for a framed question", async () => {
    h.sessions.set('client-2|shared', [
      { role: 'user', content: 'Which issues are being reported?' },
      { role: 'assistant', content: 'The Mabopane rail delays stretched into a third week [Rail Monitor].' },
    ]);
    const { system, user } = await ask(FRAMED, { session_id: 'shared' });
    expect(h.sessionReads).toEqual([{ client_id: 'client-1', session_id: 'shared' }]);
    expect(user).toBe(`user: ${FRAMED}`);
    expect(system).not.toContain('Mabopane rail delays stretched');
    expect(relevanceTiers()).toEqual([WATER_TIER]);
  });

  it('keeps a document question answerable only from the knowledge base', async () => {
    const CHUNK = 'The DA will transfer full title deeds to beneficiaries of state-subsidised housing within five years.';
    h.chunks = [{ source: 'DA 2024 Election Manifesto', content: CHUNK }];
    const question = 'What is happening with the title deeds commitment in the DA manifesto?';
    const { system } = await ask(question);
    expect(queryOf()).toBe(question);
    expect(system).toContain('Answer only from KNOWLEDGE BASE EVIDENCE');
    expect(system).toContain(CHUNK);
    expect(deliveredPassages(system)).toEqual([]);
  });

  it('still delivers recent articles when the subject matches nothing', async () => {
    const { system } = await ask('What is happening with the Kimberley bus depot fire?');
    expect(passagesFor(system, [WATER, RAIL, GAUTRAIN, MBOMBELA])).toEqual([]);
    expect(deliveredPassages(system).length).toBeGreaterThan(0);
  });

  it('keeps one extraction, one knowledge search, the query cap and the lease first', async () => {
    await ask(FRAMED);
    expect(h.extracts).toHaveLength(1);
    expect(h.kbQueries).toHaveLength(1);
    expect(relevanceTiers().length).toBeLessThanOrEqual(4);
    expect(h.events).toEqual(['lease', 'release']);
  });
});
