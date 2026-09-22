import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { installNetworkTrap, makeSupabase, networkAttempts, type Corpus, type SynthArticle, type Ev } from './agent-eval/harness';

// ---------------------------------------------------------------------------
// THE COVERING SEARCH MUST KEEP BOTH SUBJECTS, through the real chat route.
//
// A question about a RELATIONSHIP between two named subjects is answered only
// by a record covering BOTH, so one is searched for first. That search was
// built by interleaving the two subjects' leading terms and then relaxed by
// the ordinary prefix ladder, which drops trailing terms. Where the subjects
// SHARE words - the same township, the same department - the shared words lead
// and the relaxed tier can lose one subject entirely:
//
//   "What is the relationship between the Soweto water repairs and the Soweto
//    rail delays?"  ->  ... -> `soweto water`, which the water record alone
//    satisfies, and which was then reported as a record covering both.
//
// Every tier of the covering search must therefore keep a constraint that
// tells each subject apart. Relaxation drops the SHARED terms, never a
// subject's own; where a subject has no term of its own, no covering search
// runs and no covering record is reported. Each subject is still searched for
// independently either way.
//
// A record matching both subjects is a CANDIDATE SOURCE, not proof of a
// relationship. Retrieval reports only what it found; the flag is a
// diagnostic and never reaches the model.
//
// Retrieval, evidence assembly and the route's budgeting are real; auth, the
// usage lease, knowledge/PMG search, keyword extraction, writes and the
// provider are stubbed and recorded. Nothing here evaluates a generated
// answer.
// ---------------------------------------------------------------------------

const h = vi.hoisted(() => ({
  client: null as unknown,
  events: [] as string[],
  chunks: [] as Array<{ content: string; source: string }>,
  kbQueries: [] as Array<{ query: string; keywords: string | undefined }>,
  extracts: [] as string[],
  inputs: [] as Array<{ system: string; user: string }>,
  /** Every article query: the terms of each or() filter it carried, and the
   *  ids it returned. The relevance leg is the only one that filters by term. */
  articleQueries: [] as Array<{ terms: string[]; ids: string[] }>,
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

// TWO SUBJECTS THAT SHARE A LOCALITY. Each decisive sentence appears in
// exactly one record, and neither record mentions the other subject, so a
// one-sided match can never be mistaken for a covering one.
const DECISIVE_WATER = 'the repair backlog reached 118 burst mains';
const WATER = article({
  id: 'soweto-water-repairs',
  title: 'Soweto water repairs enter a second month',
  source_name: 'The Witness',
  content: `Crews returned to Soweto on Monday. The municipality confirmed ${DECISIVE_WATER} across the `
    + 'southern reservoir zone, and said the repairs would continue into June.',
  published_at: hoursAgo(40), created_at: hoursAgo(40),
});
const DECISIVE_RAIL = 'the operator cancelled 42 peak services';
const RAIL = article({
  id: 'soweto-rail-delays',
  title: 'Soweto rail delays continue into a third week',
  source_name: 'Rail Monitor',
  content: `Commuters faced a third week of disruption in Soweto. PRASA confirmed ${DECISIVE_RAIL} during `
    + 'the morning window, and said the recovery plan would run to the end of the quarter.',
  published_at: hoursAgo(42), created_at: hoursAgo(42),
});
/** The only kind of record that can answer a question about a link between
 *  them: one covering BOTH. */
const DECISIVE_JOINT = 'the same contractor missed both maintenance rosters';
const JOINT = article({
  id: 'soweto-report-both',
  title: 'Soweto report ties the water repairs to the rail delays',
  source_name: 'Provincial Monitor',
  content: `A provincial report found ${DECISIVE_JOINT}, and said the Soweto water repairs and the Soweto `
    + 'rail delays were signed off by the same department in the same quarter.',
  published_at: hoursAgo(38), created_at: hoursAgo(38),
});

// TWO SUBJECTS THAT SHARE THEIR LEADING TERMS: everything that distinguishes
// them sits BEHIND the words they have in common.
const DECISIVE_BUDGET = 'the equipment allocation fell by R412 million';
const BUDGET = article({
  id: 'gauteng-health-budget',
  title: 'Gauteng health budget cuts confirmed for the coming term',
  source_name: 'Budget Watch',
  content: `The Gauteng health budget cuts were confirmed on Tuesday. Officials said ${DECISIVE_BUDGET} `
    + 'across the province, and that ordering would be paused until the next cycle.',
  published_at: hoursAgo(41), created_at: hoursAgo(41),
  province_tags: ['gauteng'],
});
const DECISIVE_VACANCIES = 'one in five nursing posts stood empty';
const VACANCIES = article({
  id: 'gauteng-health-vacancies',
  title: 'Gauteng health vacancies leave wards short-handed',
  source_name: 'Clinic Report',
  content: `The Gauteng health vacancies have persisted for a year. The department confirmed `
    + `${DECISIVE_VACANCIES} in provincial hospitals, and said recruitment would resume in July.`,
  published_at: hoursAgo(43), created_at: hoursAgo(43),
  province_tags: ['gauteng'],
});

// TWO SUBJECTS IN DIFFERENT PLACES: the case package K measured, kept here as
// a control on this package's own file.
const DECISIVE_MABOPANE = 'the Mabopane line lost 42 peak services';
const MABOPANE = article({
  id: 'mabopane-rail-delays',
  title: 'Mabopane rail delays stretch into a third week',
  source_name: 'Rail Monitor',
  content: `Commuters faced a third week of disruption. PRASA confirmed ${DECISIVE_MABOPANE} during the `
    + 'morning window, and said the recovery plan would run to the end of the quarter.',
  published_at: hoursAgo(42), created_at: hoursAgo(42),
});

/** Newer, unrelated reporting about none of the subjects: enough of it that
 *  the recency leg cannot reach any target on its own. */
const FILLERS = Array.from({ length: 60 }, (_, i) => article({
  id: `filler-${i}`,
  title: `Provincial briefing ${i}`,
  source_name: 'Filler Daily',
  content: `Treasury officials briefed reporters on the provincial outlook ${i}. `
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
  builder.then = (resolve: unknown, reject: unknown) =>
    then((value: { data?: Array<{ id: string }> }) => {
      record.ids = (value.data ?? []).map((row) => row.id);
      return (resolve as (v: unknown) => unknown)(value);
    }, reject);
  return builder;
}

function database(articles: SynthArticle[]) {
  const { client } = makeSupabase({ articles, entities: [] } as Corpus);
  h.client = {
    ...client,
    from(table: string) {
      if (table === 'agent_sessions') {
        const query = {
          select: () => query,
          eq: () => query,
          abortSignal: () => query,
          maybeSingle: async () => ({ data: null, error: null }),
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

const SHARED_LOCALITY = [WATER, RAIL, ...FILLERS];
const SHARED_LEADING = [BUDGET, VACANCIES, ...FILLERS];
const SEPARATE_PLACES = [WATER, MABOPANE, ...FILLERS];

beforeEach(() => {
  installNetworkTrap();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  for (const method of ['log', 'warn', 'error', 'info'] as const) vi.spyOn(console, method).mockImplementation(() => {});
  h.chunks = [];
  database(SHARED_LOCALITY);
});
afterEach(() => {
  expect(networkAttempts()).toEqual([]);
  vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks();
});

type SseEvent = { type: string; text?: string; tokens_used?: number };

async function send(message: string) {
  h.inputs = []; h.kbQueries = []; h.extracts = []; h.events = []; h.articleQueries = [];
  const res = await POST(new NextRequest('https://app.test/api/agent/chat', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ message, request_type: 'query' }),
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
async function ask(message: string) {
  const { status, events } = await send(message);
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
/** The term lists of the relevance leg's queries, in the order they ran. */
const relevanceTiers = () => h.articleQueries.filter((q) => q.terms.length > 0).map((q) => q.terms);
/** Every query the relevance leg ran: its terms and the records it returned. */
const relevanceQueries = () => h.articleQueries.filter((q) => q.terms.length > 0);
const contextLog = () => vi.mocked(console.log).mock.calls
  .filter((c) => c[0] === '[agent/context] recent article count').map((c) => c[1]).at(-1) as Record<string, unknown>;

/** Each record as its own subject, asked for by name, delivers it. A
 *  multi-subject request must deliver exactly this: same text, source, date
 *  and record. */
async function namedPassage(question: string, target: SynthArticle, decisive: string): Promise<Passage> {
  const passage = deliveredPassages((await ask(question)).system).find((p) => p.url === urlOf(target))!;
  expect(passage?.excerpt).toContain(decisive);
  return passage;
}

const SHARED_QUESTION = 'What is the relationship between the Soweto water repairs and the Soweto rail delays?';
const SHARED_REVERSED = 'What is the relationship between the Soweto rail delays and the Soweto water repairs?';
const LEADING_QUESTION = 'What is the relationship between the Gauteng health budget cuts and the Gauteng health vacancies?';
const SEPARATE_QUESTION = 'What is the link between the Soweto water repairs and the Mabopane rail delays?';

/** The covering tiers each question runs, in order: the tightest carries the
 *  shared term plus one distinguishing term from each subject, the relaxed one
 *  carries the distinguishing terms alone. */
const SHARED_COVERING = [['soweto', 'water', 'rail'], ['water', 'rail']];
const WATER_TIER = ['soweto', 'water', 'repairs'];
const SOWETO_RAIL_TIER = ['soweto', 'rail', 'delays'];
const MABOPANE_TIER = ['mabopane', 'rail', 'delays'];

/** A term belongs to exactly one subject when the other subject's terms do not
 *  contain it. Every covering tier must carry one from each side. */
function keepsBothSubjects(tier: string[], first: string[], second: string[]): boolean {
  const shared = first.filter((t) => second.includes(t));
  const own = (terms: string[]) => terms.filter((t) => !shared.includes(t));
  return tier.some((t) => own(first).includes(t)) && tier.some((t) => own(second).includes(t));
}

describe('a relationship question whose subjects share a locality', () => {
  it('runs every covering tier with a term that tells each subject apart', async () => {
    const { system } = await ask(SHARED_QUESTION);
    // The four queries, in the order the leg ran them: the covering search,
    // each subject on its own, then the covering search relaxed. The relaxed
    // tier keeps `rail` - it does not fall back to `soweto water`, which the
    // water record alone satisfies.
    expect(relevanceQueries()).toEqual([
      { terms: SHARED_COVERING[0]!, ids: [] },
      { terms: WATER_TIER, ids: [WATER.id] },
      { terms: SOWETO_RAIL_TIER, ids: [RAIL.id] },
      { terms: SHARED_COVERING[1]!, ids: [] },
    ]);
    for (const tier of SHARED_COVERING) {
      expect(keepsBothSubjects(tier, ['soweto', 'water', 'repairs'], ['soweto', 'rail', 'delays'])).toBe(true);
    }
    expect(system).toBeTruthy();
  });

  it('reports no record covering both when only separate records exist', async () => {
    const { system } = await ask(SHARED_QUESTION);
    expect(contextLog()).toEqual(expect.objectContaining({
      relationship_requested: true,
      covering_searched: true,
      relationship_matched: false,
    }));
    expect(passagesFor(system, [JOINT])).toEqual([]);
  });

  it('still delivers each subject on its own evidence', async () => {
    const water = await namedPassage('What more about the Soweto water repairs?', WATER, DECISIVE_WATER);
    const rail = await namedPassage('What more about the Soweto rail delays?', RAIL, DECISIVE_RAIL);
    const { system } = await ask(SHARED_QUESTION);
    expect(passagesFor(system, [WATER, RAIL])).toEqual([water, rail].sort(byUrl));
  });

  it('reads the subjects the same way in either order', async () => {
    const { system } = await ask(SHARED_REVERSED);
    expect(relevanceTiers()).toEqual([
      ['soweto', 'rail', 'water'],
      SOWETO_RAIL_TIER,
      WATER_TIER,
      ['rail', 'water'],
    ]);
    expect(contextLog()).toEqual(expect.objectContaining({ relationship_requested: true, relationship_matched: false }));
    expect(passagesFor(system, [WATER, RAIL]).map((p) => p.url)).toEqual([urlOf(RAIL), urlOf(WATER)].sort());
  });
});

describe('a relationship question whose subjects share their leading terms', () => {
  beforeEach(() => database(SHARED_LEADING));

  it('does not relax to the words the two subjects have in common', async () => {
    await ask(LEADING_QUESTION);
    const first = ['gauteng', 'health', 'budget', 'cuts'];
    const second = ['gauteng', 'health', 'vacancies'];
    expect(relevanceTiers()).toEqual([
      ['gauteng', 'budget', 'vacancies'],
      ['gauteng', 'health', 'budget'],
      ['gauteng', 'health', 'vacancies'],
      ['budget', 'vacancies'],
    ]);
    for (const tier of [['gauteng', 'budget', 'vacancies'], ['budget', 'vacancies']]) {
      expect(keepsBothSubjects(tier, first, second)).toBe(true);
    }
  });

  it('reports no covering record, and delivers each subject', async () => {
    const budget = await namedPassage('What more about the Gauteng health budget cuts?', BUDGET, DECISIVE_BUDGET);
    const vacancies = await namedPassage('What more about the Gauteng health vacancies?', VACANCIES, DECISIVE_VACANCIES);
    const { system } = await ask(LEADING_QUESTION);
    expect(contextLog()).toEqual(expect.objectContaining({ relationship_requested: true, relationship_matched: false }));
    expect(passagesFor(system, [BUDGET, VACANCIES])).toEqual([budget, vacancies].sort(byUrl));
  });
});

describe('a record that does cover both subjects', () => {
  beforeEach(() => database([WATER, RAIL, JOINT, ...FILLERS]));

  it('is retrieved by the tightest covering tier and delivered whole', async () => {
    const { system } = await ask(SHARED_QUESTION);
    expect(relevanceQueries()[0]).toEqual({ terms: SHARED_COVERING[0]!, ids: [JOINT.id] });
    expect(passagesFor(system, [JOINT])).toEqual([{
      url: urlOf(JOINT),
      source: 'Provincial Monitor',
      date: JOINT.published_at!,
      excerpt: expect.stringContaining(DECISIVE_JOINT) as unknown as string,
    }]);
    expect(contextLog()).toEqual(expect.objectContaining({ relationship_requested: true, relationship_matched: true }));
  });

  it('is retrieved in either subject order', async () => {
    const { system } = await ask(SHARED_REVERSED);
    expect(relevanceQueries()[0]).toEqual({ terms: ['soweto', 'rail', 'water'], ids: [JOINT.id] });
    expect(passagesFor(system, [JOINT])[0]?.excerpt).toContain(DECISIVE_JOINT);
    expect(contextLog()).toEqual(expect.objectContaining({ relationship_matched: true }));
  });

  it('is a candidate source only: the finding never reaches the model', async () => {
    const { system, user } = await ask(SHARED_QUESTION);
    expect(user).toBe(`user: ${SHARED_QUESTION}`);
    expect(`${system}\n${user}`).not.toContain('relationship_matched');
    expect(`${system}\n${user}`).not.toContain('covering');
  });
});

describe('subjects that cannot be told apart', () => {
  const CONTAINED = 'What is the relationship between the Soweto water repairs and the water repairs?';

  it('run no covering search, and report no covering record', async () => {
    const { system } = await ask(CONTAINED);
    expect(relevanceTiers()).toEqual([WATER_TIER, ['water', 'repairs']]);
    expect(contextLog()).toEqual(expect.objectContaining({
      relationship_requested: true,
      covering_searched: false,
      relationship_matched: false,
    }));
    expect(passagesFor(system, [WATER])[0]?.excerpt).toContain(DECISIVE_WATER);
  });
});

describe('package K behaviour this repair preserves', () => {
  it('keeps the covering tiers of two subjects in different places', async () => {
    database(SEPARATE_PLACES);
    const { system } = await ask(SEPARATE_QUESTION);
    expect(relevanceTiers()).toEqual([
      ['soweto', 'mabopane', 'water'],
      WATER_TIER,
      MABOPANE_TIER,
      ['soweto', 'mabopane'],
    ]);
    expect(contextLog()).toEqual(expect.objectContaining({ relationship_requested: true, relationship_matched: false }));
    expect(passagesFor(system, [WATER, MABOPANE]).map((p) => p.url))
      .toEqual([urlOf(WATER), urlOf(MABOPANE)].sort());
  });

  it('searches for no covering record when the question asks for an update', async () => {
    const { system } = await ask('What is happening with the Soweto water repairs and the Soweto rail delays?');
    expect(relevanceTiers()).toEqual([WATER_TIER, SOWETO_RAIL_TIER]);
    expect(contextLog()).toEqual(expect.objectContaining({
      relationship_requested: false,
      covering_searched: false,
      relationship_matched: false,
    }));
    expect(passagesFor(system, [WATER, RAIL]).map((p) => p.url)).toEqual([urlOf(RAIL), urlOf(WATER)].sort());
  });

  it('searches for no covering record when the question compares the subjects', async () => {
    const { system } = await ask('How do the Soweto water repairs compare with the Soweto rail delays?');
    expect(relevanceTiers()).toEqual([WATER_TIER, SOWETO_RAIL_TIER]);
    expect(contextLog()).toEqual(expect.objectContaining({ relationship_requested: false, relationship_matched: false }));
    expect(passagesFor(system, [WATER, RAIL]).map((p) => p.url)).toEqual([urlOf(RAIL), urlOf(WATER)].sort());
  });

  it('keeps a document question answerable only from the knowledge base', async () => {
    const CHUNK = 'The DA will transfer full title deeds to beneficiaries of state-subsidised housing within five years.';
    h.chunks = [{ source: 'DA 2024 Election Manifesto', content: CHUNK }];
    const question = 'What is the relationship between the title deeds commitment and the rental stock commitment in the DA manifesto?';
    const { system } = await ask(question);
    expect(h.kbQueries[0]!.query).toBe(question);
    expect(system).toContain('Answer only from KNOWLEDGE BASE EVIDENCE');
    expect(system).toContain(CHUNK);
    expect(deliveredPassages(system)).toEqual([]);
  });

  it('keeps one extraction, one knowledge search, four queries and the lease first', async () => {
    await ask(SHARED_QUESTION);
    expect(h.extracts).toHaveLength(1);
    expect(h.kbQueries).toHaveLength(1);
    expect(relevanceTiers().length).toBeLessThanOrEqual(4);
    expect(h.events).toEqual(['lease', 'release']);
  });
});
