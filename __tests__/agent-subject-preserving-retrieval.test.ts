import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ---------------------------------------------------------------------------
// A REQUEST NAMING SOWETO MUST NOT BE ANSWERED WITH ALEXANDRA, through the
// real chat route.
//
// The relevance ladder relaxes by dropping the LAST terms. When a request
// describes what it wants before naming it - "the latest report ON THE Soweto
// water repairs" - the described words lead and the naming words trail, so the
// prefix that finally matched had dropped the subject:
//
//   latest report soweto water repairs -> 0 rows
//   latest report soweto               -> 0 rows
//   latest report                      -> 14 rows, all Alexandra
//
// Twelve were kept and five Alexandra passages were handed to the answer
// provider for a question that names Soweto. Saturation, timeout and query
// errors were all false: nothing announced the substitution.
//
// The question marks its own handover - a topic introducer ("about", "on")
// followed by a determiner - so the phrase behind it is asked for as one more
// tier, after the tighter tiers fail and before the looser prefixes run. No
// term is removed from the request, no word list decides anything, and the
// four-query cap, kept-row limit, deadlines and request ceiling are unchanged.
//
// This file also carries the permanent detector for I15, which every earlier
// campaign missed: request-wide terms are interleaved across subjects, and
// taking them from the first subject alone reorders the evidence the model
// reads. That is asserted here as delivered-passage order.
//
// Retrieval, evidence assembly, the session reader and the route's budgeting
// are real; auth, the usage lease, knowledge/PMG search, keyword extraction,
// writes and the provider are stubbed and recorded. Nothing here evaluates a
// generated answer, and nothing here establishes the live extractor's output.
// ---------------------------------------------------------------------------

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

import {
  FILLERS, article, deliveredPassages, hoursAgo, namedRetrieval, urlOf,
} from './agent-eval/named-retrieval';
import { FINAL_INPUT_TOKEN_BUDGET } from '@/lib/ai/agent-prompt';

// The corpus fixtures, the recording database, the real-route call and the
// passage readers are shared with the other named-subject retrieval files.
// The mocks above and every assertion below are this file's own, and the
// network trap still asserts per test that no request left the process.
const {
  afterEachRequest, ask, beforeEachRequest, contextLog, database, namedCorpus, passagesFor, queryOf, relevanceQueries, selectedUrls,
} = namedRetrieval(h);

beforeEach(beforeEachRequest);
afterEach(afterEachRequest);


const REPORTS = 'Latest report on Alexandra water repairs';
const WATER = 'Soweto water repairs';

/** The seven requests package M recorded as failing, which now reach the
 *  subject they name. Each runs against fourteen newer competing records that
 *  share every surviving word. */
const REPAIRED = [
  ['degraded extraction', 'the latest report on the Soweto water repairs', null, 'Alexandra water repairs'],
  ['empty extraction', 'the latest report on the Soweto water repairs', '', 'Alexandra water repairs'],
  ['invented framing keywords', 'the latest report on the Soweto water repairs', 'latest news Soweto water repairs', 'Alexandra water repairs'],
  ['question form', 'What is the latest report on the Soweto water repairs?', null, 'Alexandra water repairs'],
  ['command form', 'Tell me about the latest report on the Soweto water repairs.', null, 'Alexandra water repairs'],
  ['no modifier before report', 'the report on the Soweto water repairs', null, 'Alexandra water repairs'],
  ['competing report records', 'the latest report on the Soweto water repairs', null, REPORTS],
] as const;

describe('a request that names its subject after describing it', () => {
  it.each(REPAIRED)('%s', async (_label, question, keywords, stem) => {
    const { target, decoys } = namedCorpus(WATER, stem);
    h.keywords = keywords === null ? null : () => keywords;
    const { system } = await ask(question);
    expect(queryOf()).toBe(question);
    expect(relevanceQueries().length).toBeLessThanOrEqual(4);
    expect(selectedUrls()).toContain(urlOf(target));
    expect(passagesFor(system, [target])).toHaveLength(1);
    expect(passagesFor(system, [target])[0]?.excerpt).toContain('seventeen to three');
    // The substitution this package repairs: not one competing passage.
    expect(passagesFor(system, decoys)).toEqual([]);
  });

  it('asks for the phrase the question hands over to, after the tighter tiers', async () => {
    namedCorpus(WATER, REPORTS);
    await ask('the latest report on the Soweto water repairs');
    expect(relevanceQueries().map((q) => q.terms)).toEqual([
      ['latest', 'report', 'soweto', 'water', 'repairs'],
      ['latest', 'report', 'soweto'],
      ['soweto', 'water', 'repairs'],
    ]);
  });

  it('never answers from the tier that returned the other township', async () => {
    // On this baseline the phrase matches first, so the damaging `latest report`
    // tier is never reached at all. Both properties are asserted: it is not
    // asked, and none of its rows reaches the answer.
    const { target, decoys } = namedCorpus(WATER, REPORTS);
    const { system } = await ask('the latest report on the Soweto water repairs');
    expect(relevanceQueries().map((q) => q.terms)).not.toContainEqual(['latest', 'report']);
    expect(passagesFor(system, decoys)).toEqual([]);
    expect(passagesFor(system, [target])).toHaveLength(1);
    expect(selectedUrls()).not.toContain(urlOf(decoys[0]!));
  });

  it('reports no saturation, timeout or query error for the repaired request', async () => {
    namedCorpus(WATER, REPORTS);
    await ask('the latest report on the Soweto water repairs');
    expect(contextLog()).toEqual(expect.objectContaining({
      relevance_saturated: false, relevance_timed_out: false, relevance_query_errors: 0,
    }));
  });

  it('keeps clean extraction on its existing one-tier path', async () => {
    const { target, decoys } = namedCorpus(WATER, REPORTS);
    h.keywords = () => 'Soweto water repairs';
    const { system } = await ask('the latest report on the Soweto water repairs');
    expect(relevanceQueries().map((q) => q.terms)).toEqual([
      ['soweto', 'water', 'repairs', 'latest', 'report'], ['soweto', 'water', 'repairs'],
    ]);
    expect(passagesFor(system, [target])).toHaveLength(1);
    expect(passagesFor(system, decoys)).toEqual([]);
  });
});

describe('which handover, and how small a phrase', () => {
  it('reads the LAST handover, not the first', async () => {
    // Two topic handovers: "on the update" and "about the Soweto water
    // repairs". Only the last one names what the request wants.
    const { target, decoys } = namedCorpus(WATER, REPORTS);
    const { system } = await ask('the latest report on the update about the Soweto water repairs');
    expect(relevanceQueries().map((q) => q.terms)).toContainEqual(['soweto', 'water', 'repairs']);
    expect(passagesFor(system, [target])).toHaveLength(1);
    expect(passagesFor(system, decoys)).toEqual([]);
  });

  it('RECORDS A LIMIT: a handed-over phrase thinner than a tier is not asked for', async () => {
    // One searchable term is below the ladder's own minimum, so no tier is
    // added: the request keeps exactly the tiers it had, and the loose prefix
    // still reaches the other township's reports. A one-term subject is
    // separate outstanding work.
    const { target, decoys } = namedCorpus(WATER, REPORTS);
    const { system } = await ask('the latest report on the Gautrain');
    expect(relevanceQueries().map((q) => q.terms)).toEqual([
      ['latest', 'report', 'gautrain'], ['latest', 'report'],
    ]);
    expect(passagesFor(system, [target])).toEqual([]);
    expect(passagesFor(system, decoys).length).toBeGreaterThan(0);
  });

  it('reads a handover inside an opening the framing rules remove', async () => {
    // "What is happening ABOUT THE Soweto water repairs?" hands its topic over
    // inside the opening those rules strip. Reading only the trimmed text
    // leaves the request with `alexandra rail` and `alexandra`, which returns
    // fourteen rows and delivers six Alexandra passages; reading the question
    // as asked reaches the Soweto record instead.
    const { target, decoys } = namedCorpus(WATER, REPORTS);
    h.keywords = () => 'Alexandra rail';
    const { system } = await ask('What is happening about the Soweto water repairs?');
    expect(relevanceQueries().map((q) => q.terms)).toEqual([
      ['alexandra', 'rail', 'soweto', 'water', 'repairs'],
      ['alexandra', 'rail', 'soweto'],
      ['soweto', 'water', 'repairs'],
    ]);
    expect(passagesFor(system, [target])).toHaveLength(1);
    expect(passagesFor(system, decoys)).toEqual([]);
  });
});

describe('names that contain the describing words are still retrieved whole', () => {
  const NAMES = [
    ['Latest Report on the World funding', 'Review on the World funding', 'the latest report on the World funding'],
    ['Report on the World funding', 'Review on the World funding', 'Report on the World funding'],
    ['Report of the World funding', 'Review of the World funding', 'Report of the World funding'],
    ['Report and the World funding', 'Review and the World funding', 'Report and the World funding'],
    ['Latest Report on the Soweto water repairs', 'Soweto water repairs', 'the latest report on the Soweto water repairs'],
  ] as const;

  it.each(NAMES)('%s', async (name, stem, question) => {
    const { target, decoys } = namedCorpus(name, stem);
    const { system } = await ask(question);
    expect(selectedUrls()).toContain(urlOf(target));
    expect(passagesFor(system, [target])).toHaveLength(1);
    expect(passagesFor(system, decoys)).toEqual([]);
  });

  it('keeps a partially described title on its relaxed name query', async () => {
    // The stored title has no "funding"; the three-term prefix finds it before
    // the handed-over phrase is ever asked for.
    const { target, decoys } = namedCorpus('Latest Report on the World', 'World funding');
    const { system } = await ask('the Latest Report on the World funding');
    expect(relevanceQueries().map((q) => q.terms)).toEqual([
      ['latest', 'report', 'world', 'funding'], ['latest', 'report', 'world'],
    ]);
    expect(passagesFor(system, [target])).toHaveLength(1);
    expect(passagesFor(system, decoys)).toEqual([]);
  });
});

describe('a shorter name keeps its relaxed name query', () => {
  // Promoted from the independent review of package N, without its optional
  // evidence-write hook. Each stored title lacks the last word of the request,
  // so the two-term prefix is the query that identifies it, and fourteen newer
  // records share the words behind the handover.
  const SHORT_NAMES = [
    ['bare', 'Report on the World funding', 'Report on the World', 'World funding', null],
    ['determiner', 'the Report on the World funding', 'Report on the World', 'World funding', null],
    ['framed, empty extraction', 'What is happening with the Report on the World funding?', 'Report on the World', 'World funding', ''],
    ['command', 'Tell me about the Report on the World funding.', 'Report on the World', 'World funding', null],
    ['clean name keywords', 'the Report on the World funding', 'Report on the World', 'World funding', 'Report on the World'],
    ['a different name entirely', 'Focus on the Family funding', 'Focus on the Family', 'Family funding', null],
  ] as const;

  it.each(SHORT_NAMES)('%s', async (_label, question, name, competitors, keywords) => {
    const { target, decoys } = namedCorpus(name, competitors);
    h.keywords = keywords === null ? null : () => keywords;
    const { system } = await ask(question);
    expect(relevanceQueries().length).toBeLessThanOrEqual(4);
    expect(selectedUrls()).toContain(urlOf(target));
    expect(passagesFor(system, [target])).toHaveLength(1);
    expect(passagesFor(system, [target])[0]?.excerpt).toContain('seventeen to three');
    expect(passagesFor(system, decoys)).toEqual([]);
  });

  it('answers from the two-term name query, not the handed-over phrase', async () => {
    // The prefix still holds the phrase's first word, so it runs first, matches
    // the one stored name and ends the ladder. `world funding` is never asked,
    // which is what keeps the shorter name safe on this baseline.
    const { target, decoys } = namedCorpus('Report on the World', 'World funding');
    const { system } = await ask('the Report on the World funding');
    expect(relevanceQueries().map((q) => q.terms)).toEqual([
      ['report', 'world', 'funding'], ['report', 'world'],
    ]);
    expect(relevanceQueries().map((q) => q.terms)).not.toContainEqual(['world', 'funding']);
    expect(passagesFor(system, [target])).toHaveLength(1);
    expect(passagesFor(system, decoys)).toEqual([]);
  });

  it('never asks the same question twice', async () => {
    // Here the handed-over phrase IS the request's own two leading terms, so
    // asking for it again would spend a query on a question already answered.
    const { target } = namedCorpus('World report', 'Gauteng funding');
    const { system } = await ask('about the World funding');
    expect(relevanceQueries().map((q) => q.terms)).toEqual([['world', 'funding'], ['world']]);
    expect(passagesFor(system, [target])).toHaveLength(1);
  });

  it('still asks the handed-over phrase first when the prefix has dropped the name', async () => {
    namedCorpus(WATER, REPORTS);
    await ask('the latest report on the Soweto water repairs');
    expect(relevanceQueries().map((q) => q.terms)).toEqual([
      ['latest', 'report', 'soweto', 'water', 'repairs'],
      ['latest', 'report', 'soweto'],
      ['soweto', 'water', 'repairs'],
    ]);
  });
});

describe('what this package does not decide', () => {
  it('RECORDS A LIMIT: no determiner behind the topic introducer', async () => {
    const { target } = namedCorpus(WATER, REPORTS);
    const { system } = await ask('the latest report on Soweto water repairs');
    expect(passagesFor(system, [target])).toEqual([]);
  });

  it('RECORDS A LIMIT: a describing word with no handover at all', async () => {
    const { target } = namedCorpus(WATER, REPORTS);
    const { system } = await ask('the latest Soweto water repairs');
    expect(passagesFor(system, [target])).toEqual([]);
  });
});

describe('I15: request-wide terms are interleaved across subjects', () => {
  it('orders delivered evidence by the interleaved terms, not the first subject', async () => {
    // Promoted from the preserved review probe. Taking request-wide terms from
    // the first subject alone leaves the second subject's record ranked below
    // rows that merely repeat the first subject's words, which reorders what
    // the answer provider reads first and is shed first under the ceiling.
    const first = article({ id: 'soweto-water', title: 'Soweto water repairs enter a second month',
      content: 'Soweto water repairs: the municipality confirmed the repair backlog reached 118 burst mains. The final vote was seventeen to three.',
      published_at: hoursAgo(44), created_at: hoursAgo(44) });
    const second = article({ id: 'mabopane-rail', title: 'Mabopane rail delays stretch into a third week',
      content: 'Mabopane rail delays: PRASA confirmed the line lost 42 peak services. The final vote was seventeen to three.',
      published_at: hoursAgo(43), created_at: hoursAgo(43) });
    const noise = Array.from({ length: 10 }, (_, i) => article({ id: `soweto-noise-${i}`,
      title: `Soweto water notice ${i}`,
      content: `Soweto water notice ${i}: routine maintenance in the water network continues.`,
      published_at: hoursAgo(20 + i), created_at: hoursAgo(20 + i) }));
    database([first, second, ...noise, ...FILLERS]);
    const { system } = await ask('What is happening with the Soweto water repairs and the Mabopane rail delays?');
    const order = deliveredPassages(system).map((p) => p.url.split('/').pop());
    expect(order.slice(0, 2)).toEqual(['mabopane-rail', 'soweto-water']);
    expect(relevanceQueries().map((q) => q.terms)).toEqual([
      ['soweto', 'water', 'repairs'], ['mabopane', 'rail', 'delays'],
    ]);
  });
});

describe('the boundaries the earlier packages set still hold', () => {
  it('still splits two named subjects and searches for each', async () => {
    const { target } = namedCorpus(WATER, REPORTS);
    const { system } = await ask('What is happening with the Soweto water repairs and the Mabopane rail delays?');
    expect(relevanceQueries().map((q) => q.terms)).toEqual([
      ['soweto', 'water', 'repairs'], ['mabopane', 'rail', 'delays'], ['mabopane', 'rail'],
    ]);
    expect(passagesFor(system, [target])).toHaveLength(1);
  });

  it("still runs K2's covering search for a relationship question", async () => {
    namedCorpus(WATER, REPORTS);
    await ask('What is the relationship between the Soweto water repairs and the Mabopane rail delays?');
    expect(relevanceQueries()[0]?.terms).toEqual(['soweto', 'mabopane', 'water']);
    expect(contextLog()).toEqual(expect.objectContaining({
      relationship_requested: true, covering_searched: true, relationship_matched: false,
    }));
  });

  it("still runs B's municipal tier first for a local-government question", async () => {
    namedCorpus(WATER, REPORTS);
    await ask('What are councillors saying about the Mbombela water crisis?');
    expect(relevanceQueries()[0]?.terms).toEqual(['municipal']);
  });

  it('adds no saturation and no extra query when the named phrase is asked for', async () => {
    // This asserts what it says: the added tier does not saturate the leg and
    // does not exceed the cap. B's actual saturation behaviour is exercised in
    // agent-article-retrieval-recency.test.ts and is untouched here.
    namedCorpus(WATER, 'Soweto water notice');
    await ask('the report on the Soweto water repairs');
    expect(contextLog()).toEqual(expect.objectContaining({
      relevance_saturated: false, relevance_timed_out: false, relevance_query_errors: 0,
    }));
    expect(relevanceQueries().length).toBeLessThanOrEqual(4);
  });

  it('keeps a resolved reference searching with its conversation', async () => {
    const { target } = namedCorpus(WATER, REPORTS);
    const turns = [
      { role: 'user', content: 'Which service delivery issues are being reported?' },
      { role: 'assistant', content: 'The Soweto water repairs entered a second month [The Witness].' },
    ];
    const { system } = await ask('What is happening with it?', { conversation_history: turns });
    expect(passagesFor(system, [target])).toHaveLength(1);
  });

  it("never reads another tenant's session for the repaired request", async () => {
    const { target } = namedCorpus(WATER, REPORTS);
    h.sessions.set('client-2|shared', [{ role: 'assistant', content: 'FOREIGN_TENANT_REPORT' }]);
    const question = 'the latest report on the Soweto water repairs';
    const { system, user } = await ask(question, { session_id: 'shared', client_id: 'client-2' });
    expect(h.sessionReads).toEqual([{ client_id: 'client-1', session_id: 'shared' }]);
    expect(user).toBe(`user: ${question}`);
    expect(system).not.toContain('FOREIGN_TENANT_REPORT');
    expect(passagesFor(system, [target])).toHaveLength(1);
  });

  it('keeps a document request answerable only from the knowledge base', async () => {
    const CHUNK = 'The DA will transfer full title deeds to beneficiaries of state-subsidised housing within five years.';
    h.chunks = [{ source: 'DA 2024 Election Manifesto', content: CHUNK }];
    namedCorpus(WATER, REPORTS);
    const question = 'the latest report on the title deeds commitment in the DA manifesto';
    const { system } = await ask(question);
    expect(queryOf()).toBe(question);
    expect(system).toContain('Answer only from KNOWLEDGE BASE EVIDENCE');
    expect(system).toContain(CHUNK);
    expect(deliveredPassages(system)).toEqual([]);
  });

  it('keeps one extraction, one knowledge search, the query cap and the lease first', async () => {
    namedCorpus(WATER, REPORTS);
    const input = await ask('the latest report on the Soweto water repairs');
    expect(h.extracts).toHaveLength(1);
    expect(h.kbQueries).toHaveLength(1);
    expect(relevanceQueries().length).toBeLessThanOrEqual(4);
    expect(h.events).toEqual(['lease', 'release']);
    expect(Math.ceil(input.system.length / 4) + Math.ceil(input.user.length / 4))
      .toBeLessThanOrEqual(FINAL_INPUT_TOKEN_BUDGET);
  });

  it('keeps at most twelve relevance rows in the context', async () => {
    namedCorpus(WATER, REPORTS);
    await ask('the latest report on the Soweto water repairs');
    const kept = contextLog().relevance_in_context as number;
    expect(kept).toBeLessThanOrEqual(12);
  });
});
