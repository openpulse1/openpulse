import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ---------------------------------------------------------------------------
// A RELAXED TIER MUST EARN ITS PLACE BY BEING MORE SPECIFIC, through the real
// chat route.
//
// The ladder relaxes by dropping terms, and a request that describes its
// subject before naming it gives two ways to relax: the leading prefix, and
// the phrase the question hands over to. Package N ran the phrase first
// always; package N2 ordered the two by whether the prefix still held the
// phrase's first word. Sharing a word proves nothing:
//
//   "the Eskom report on the Eskom load shedding" -> `eskom report` -> 14 rows
//      about tariffs, five delivered, the load-shedding record absent
//   keywords "Soweto latest" -> `soweto latest` -> 14 bulletins, five
//      delivered, the water-repairs record absent
//
// and a two-term phrase is no more specific than the two-term prefix it
// displaces, so running it first only swaps one guess for another:
//
//   "the Annual Report on the World funding" -> `world funding` -> 14 rows
//      about other World funding, five delivered; the stored "Report on the
//      World" is not reachable by any tier this request can form
//
// The order here is the ladder's own principle, applied to both candidates:
// MOST SPECIFIC FIRST. The handed-over phrase runs before the two-term prefix
// when it carries more terms than that prefix, and is not asked for at all
// when it does not. Nothing is removed from any request, no word list decides
// anything, and the four-query cap, kept rows, deadlines and the request
// ceiling are unchanged.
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
  FILLERS, article, hoursAgo, namedRetrieval, urlOf,
} from './agent-eval/named-retrieval';
import { FINAL_INPUT_TOKEN_BUDGET } from '@/lib/ai/agent-prompt';

// The corpus fixtures, the recording database, the real-route call and the
// passage readers are shared with the other named-subject retrieval files.
// The mocks above and every assertion below are this file's own, and the
// network trap still asserts per test that no request left the process.
const {
  afterEachRequest, ask, beforeEachRequest, contextLog, database, namedCorpus, passagesFor, queryOf, relevanceQueries, selectedUrls, sizedCorpus,
} = namedRetrieval(h);

beforeEach(beforeEachRequest);
afterEach(afterEachRequest);


/** Every case names a stored record, the competitors that share what a
 *  relaxed query would keep, and the extraction shape.
 *
 *  Cases are split by OUTCOME, and the split is the point. A supported case
 *  asserts the request is answered from the record it names. A documented
 *  failure asserts the defect that is present on this baseline, exactly as it
 *  behaves today: those checks passing does NOT mean the feature works, it
 *  means the known break has not moved. A repair makes them fail, which is the
 *  signal to re-measure and promote them.
 */
const SUPPORTED_CASES = [
  // Carried from the package-O investigation: a specificity FLOOR silenced the
  // phrase that names the subject and the loose prefix answered with the other
  // subject. This baseline handles both, and at every corpus size measured
  // below, so they are asserted as deliveries.
  { label: 'P2 two-term name behind the handover', question: 'the latest report on the Gautrain link',
    keywords: null, name: 'Gautrain link', stem: 'Latest report on the Metro link' },
  { label: 'P2 the same request with no extraction', question: 'the latest report on the Gautrain link',
    keywords: '', name: 'Gautrain link', stem: 'Latest report on the Metro link' },
  { label: 'P3 name the handover sits inside', question: 'Focus on the Family donor funding',
    keywords: null, name: 'Focus on the Family', stem: 'Family donor funding' },
  { label: 'P3 control, one describing word fewer', question: 'Focus on the Family funding',
    keywords: null, name: 'Focus on the Family', stem: 'Family funding' },
] as const;

/** WRONG-SUBJECT DELIVERY that this baseline does not repair. Each records the
 *  exact competing count reaching the answer, so a change in severity is
 *  detected and not just a change in pass/fail. */
const DOCUMENTED_FAILURES = [
  { label: 'R2a repeated subject word', question: 'the Eskom report on the Eskom load shedding',
    keywords: null, name: 'Eskom load shedding schedule', stem: 'Eskom report on tariffs', competing: 5 },
  { label: 'R2b extractor reordering', question: 'the latest report on the Soweto water repairs',
    keywords: 'Soweto latest', name: 'Soweto water repairs', stem: 'Latest Soweto bulletin', competing: 5 },
  { label: 'R3 shorter stored name', question: 'the Annual Report on the World funding',
    keywords: null, name: 'Report on the World', stem: 'World funding', competing: 5 },
] as const;

describe('supported: the named record answers its own request', () => {
  it.each(SUPPORTED_CASES)('$label', async (c) => {
    const { target, decoys } = namedCorpus(c.name, c.stem);
    h.keywords = c.keywords === null ? null : () => c.keywords!;
    const { system } = await ask(c.question);
    expect(queryOf()).toBe(c.question);
    expect(relevanceQueries().length).toBeLessThanOrEqual(4);
    // No request may be answered with the other subject's passages.
    expect(passagesFor(system, decoys)).toEqual([]);
    expect(selectedUrls()).toContain(urlOf(target));
    expect(passagesFor(system, [target])).toHaveLength(1);
    expect(passagesFor(system, [target])[0]?.excerpt).toContain('seventeen to three');
  });
});

describe('DOCUMENTED FAILURE: the request is answered with another subject', () => {
  // NOT a feature. These assert the break as it stands on this baseline.
  it.each(DOCUMENTED_FAILURES)('$label', async (c) => {
    const { target, decoys } = namedCorpus(c.name, c.stem);
    h.keywords = c.keywords === null ? null : () => c.keywords!;
    const { system } = await ask(c.question);
    expect(relevanceQueries().length).toBeLessThanOrEqual(4);
    // The named record is absent and competing passages take its place.
    expect(passagesFor(system, [target])).toEqual([]);
    expect(passagesFor(system, decoys)).toHaveLength(c.competing);
    // Nothing in the diagnostics announces the substitution, which is what
    // makes this class of failure expensive to notice in production.
    expect(contextLog()).toEqual(expect.objectContaining({
      relevance_saturated: false, relevance_timed_out: false, relevance_query_errors: 0,
    }));
  });
});

describe('ladder shape on this baseline', () => {
  it('DOCUMENTED FAILURE: the prefix answers before the naming phrase is asked', async () => {
    const { target, decoys } = namedCorpus('Eskom load shedding schedule', 'Eskom report on tariffs');
    const { system } = await ask('the Eskom report on the Eskom load shedding');
    // The prefix `eskom report` still holds the phrase's first word, so it runs
    // first, matches fourteen tariff reports and ends the ladder. The phrase
    // that actually names the subject, `eskom load shedding`, is NEVER ASKED.
    expect(relevanceQueries().map((q) => q.terms)).toEqual([
      ['eskom', 'report', 'load', 'shedding'], ['eskom', 'report', 'load'], ['eskom', 'report'],
    ]);
    expect(relevanceQueries().map((q) => q.terms)).not.toContainEqual(['eskom', 'load', 'shedding']);
    expect(passagesFor(system, [target])).toEqual([]);
    expect(passagesFor(system, decoys)).toHaveLength(5);
  });

  it('DOCUMENTED FAILURE: a two-term phrase is accepted unaided', async () => {
    const { target, decoys } = namedCorpus('Report on the World', 'World funding');
    const { system } = await ask('the Annual Report on the World funding');
    // `world funding` is no more specific than the prefix it displaces, and on
    // this baseline nothing measures it against anything: it is asked, it
    // matches fourteen other World funding records, and they are delivered.
    // The stored "Report on the World" is not reachable by any tier this
    // request can form, so the correct outcome would be to deliver nothing.
    expect(relevanceQueries().map((q) => q.terms)).toEqual([
      ['annual', 'report', 'world', 'funding'], ['annual', 'report', 'world'], ['world', 'funding'],
    ]);
    expect(passagesFor(system, [target])).toEqual([]);
    expect(passagesFor(system, decoys)).toHaveLength(5);
  });

  it('reports no saturation, timeout or query error while substituting', async () => {
    // Renamed from "while abstaining": on this baseline the request does not
    // abstain, it delivers five other-subject passages. The assertion is the
    // same and still passes, which is the point — every diagnostic stays
    // false while the wrong subject is served.
    namedCorpus('Report on the World', 'World funding');
    await ask('the Annual Report on the World funding');
    expect(contextLog()).toEqual(expect.objectContaining({
      relevance_saturated: false, relevance_timed_out: false, relevance_query_errors: 0,
    }));
  });
});

describe('the shorter names package N2 repaired are still retrieved', () => {
  const SHORT = [
    ['bare', 'Report on the World funding', 'Report on the World', 'World funding', null],
    ['determiner', 'the Report on the World funding', 'Report on the World', 'World funding', null],
    ['framed, empty extraction', 'What is happening with the Report on the World funding?', 'Report on the World', 'World funding', ''],
    ['command', 'Tell me about the Report on the World funding.', 'Report on the World', 'World funding', null],
    ['clean name keywords', 'the Report on the World funding', 'Report on the World', 'World funding', 'Report on the World'],
    ['a different name entirely', 'Focus on the Family funding', 'Focus on the Family', 'Family funding', null],
  ] as const;

  it.each(SHORT)('%s', async (_label, question, name, competitors, keywords) => {
    const { target, decoys } = namedCorpus(name, competitors);
    h.keywords = keywords === null ? null : () => keywords;
    const { system } = await ask(question);
    expect(selectedUrls()).toContain(urlOf(target));
    expect(passagesFor(system, [target])).toHaveLength(1);
    expect(passagesFor(system, decoys)).toEqual([]);
  });
});

describe("package N's retrieval repair is still in force", () => {
  const F1 = [
    ['degraded extraction', null],
    ['empty extraction', ''],
    ['invented framing keywords', 'latest news Soweto water repairs'],
  ] as const;

  it.each(F1)('the latest report on the Soweto water repairs, %s', async (_label, keywords) => {
    const { target, decoys } = namedCorpus('Soweto water repairs', 'Latest report on Alexandra water repairs');
    h.keywords = keywords === null ? null : () => keywords;
    const { system } = await ask('the latest report on the Soweto water repairs');
    expect(selectedUrls()).toContain(urlOf(target));
    expect(passagesFor(system, [target])).toHaveLength(1);
    expect(passagesFor(system, decoys)).toEqual([]);
  });

  it('keeps the phrase ahead of the prefix that dropped the name', async () => {
    const { target, decoys } = namedCorpus('Soweto water repairs', 'Latest report on Alexandra water repairs');
    const { system } = await ask('the latest report on the Soweto water repairs');
    // `latest report` holds nothing of `soweto water repairs`, so the phrase is
    // asked before it — and because the phrase matches, the damaging prefix is
    // never reached at all.
    expect(relevanceQueries().map((q) => q.terms)).toEqual([
      ['latest', 'report', 'soweto', 'water', 'repairs'],
      ['latest', 'report', 'soweto'],
      ['soweto', 'water', 'repairs'],
    ]);
    expect(relevanceQueries().map((q) => q.terms)).not.toContainEqual(['latest', 'report']);
    expect(passagesFor(system, decoys)).toEqual([]);
    expect(passagesFor(system, [target])).toHaveLength(1);
  });
});

describe('challenges to the specificity rule', () => {
  it('a mixed batch still selects and delivers the named record', async () => {
    // The phrase tier returns the target AND competitors that share its words.
    const target = article({ id: 'named-target', title: 'Soweto water repairs',
      content: 'Soweto water repairs: the named organisation confirmed the decision at its Tuesday meeting. The final vote was seventeen to three.',
      published_at: hoursAgo(44), created_at: hoursAgo(44) });
    const mixed = Array.from({ length: 14 }, (_, i) => article({ id: `other-subject-${i}`,
      title: `Soweto water notice ${i}`,
      content: `Soweto water repairs are mentioned in passing in notice ${i}. Its committee postponed the decision to November.`,
      published_at: hoursAgo(32 + i * 0.5), created_at: hoursAgo(32 + i * 0.5) }));
    database([target, ...mixed, ...FILLERS]);
    const { system } = await ask('the latest report on the Soweto water repairs');
    expect(selectedUrls()).toContain(urlOf(target));
    expect(passagesFor(system, [target])).toHaveLength(1);
  });

  it('never repeats a tier it has already asked', async () => {
    // The request hands over at its very start, so the phrase is exactly the
    // three-term prefix. Nothing matches it here, so a repeat would spend one
    // of the four queries re-asking a question already answered with no rows.
    namedCorpus('Alexandra water notice', 'Alexandra bulletin');
    await ask('about the Soweto water repairs');
    expect(relevanceQueries().map((q) => q.terms)).toEqual([
      ['soweto', 'water', 'repairs'], ['soweto', 'water'], ['soweto'],
    ]);
  });

  it('a legitimate two-word name still reaches its record', async () => {
    const { target, decoys } = namedCorpus('Gautrain link', 'Metro link');
    const { system } = await ask('What is happening with the Gautrain link?');
    expect(passagesFor(system, [target])).toHaveLength(1);
    expect(passagesFor(system, decoys)).toEqual([]);
  });

  it('a repeated term with no handover is unchanged', async () => {
    const { target, decoys } = namedCorpus('Eskom load shedding schedule', 'Eskom report on tariffs');
    const { system } = await ask('the Eskom load shedding schedule');
    expect(passagesFor(system, [target])).toHaveLength(1);
    expect(passagesFor(system, decoys)).toEqual([]);
  });

  it('reordered extraction that already worked keeps working', async () => {
    const { target, decoys } = namedCorpus('Soweto water repairs', 'Latest report on Alexandra water repairs');
    h.keywords = () => 'repairs Soweto water';
    const { system } = await ask('the latest report on the Soweto water repairs');
    expect(passagesFor(system, [target])).toHaveLength(1);
    expect(passagesFor(system, decoys)).toEqual([]);
  });

  it('RECORDS A LIMIT: a three-term phrase can still name the wrong thing', async () => {
    // The same ambiguity package M documented: where the handover sits inside
    // a longer name and the phrase behind it is itself specific, the phrase is
    // asked for and its records are delivered. Recorded, not repaired.
    const { target, decoys } = namedCorpus('Report on the World Bank', 'World Bank funding');
    const { system } = await ask('the Annual Report on the World Bank funding');
    expect(passagesFor(system, [target])).toEqual([]);
    expect(passagesFor(system, decoys).length).toBeGreaterThan(0);
  });
});

describe('the boundaries the earlier packages set still hold', () => {
  it('still splits two named subjects', async () => {
    const { target } = namedCorpus('Soweto water repairs', 'Latest report on Alexandra water repairs');
    const { system } = await ask('What is happening with the Soweto water repairs and the Mabopane rail delays?');
    expect(relevanceQueries().map((q) => q.terms)).toEqual([
      ['soweto', 'water', 'repairs'], ['mabopane', 'rail', 'delays'], ['mabopane', 'rail'],
    ]);
    expect(passagesFor(system, [target])).toHaveLength(1);
  });

  it("still runs B's municipal tier first", async () => {
    namedCorpus('Soweto water repairs', 'Latest report on Alexandra water repairs');
    await ask('What are councillors saying about the Mbombela water crisis?');
    expect(relevanceQueries()[0]?.terms).toEqual(['municipal']);
  });

  it("still runs K2's covering search for a relationship question", async () => {
    namedCorpus('Soweto water repairs', 'Latest report on Alexandra water repairs');
    await ask('What is the relationship between the Soweto water repairs and the Mabopane rail delays?');
    expect(contextLog()).toEqual(expect.objectContaining({
      relationship_requested: true, covering_searched: true,
    }));
  });

  it("never reads another tenant's session", async () => {
    // TENANCY ONLY. This check deliberately asserts nothing about retrieval:
    // it previously bundled a delivery assertion, so an unrelated retrieval
    // difference made a tenant-isolation check fail and read like a security
    // regression. Isolation must diagnose its own contract.
    namedCorpus('Eskom load shedding schedule', 'Eskom report on tariffs');
    h.sessions.set('client-2|shared', [{ role: 'assistant', content: 'FOREIGN_TENANT_REPORT' }]);
    const question = 'the Eskom report on the Eskom load shedding';
    const { system, user } = await ask(question, { session_id: 'shared', client_id: 'client-2' });
    expect(h.sessionReads).toEqual([{ client_id: 'client-1', session_id: 'shared' }]);
    expect(user).toBe(`user: ${question}`);
    expect(system).not.toContain('FOREIGN_TENANT_REPORT');
  });

  it('retrieves the same way whether or not a foreign session exists', async () => {
    // RETRIEVAL ONLY, and it uses a request this baseline actually serves, so
    // it measures the foreign session's (non-)effect rather than re-reporting
    // the Eskom defect. Delivery must be identical with and without it.
    const { target } = namedCorpus('Soweto water repairs', 'Latest report on Alexandra water repairs');
    const clean = await ask('the latest report on the Soweto water repairs');
    const cleanTiers = relevanceQueries().map((q) => q.terms);
    namedCorpus('Soweto water repairs', 'Latest report on Alexandra water repairs');
    h.sessions.set('client-2|shared', [{ role: 'assistant', content: 'FOREIGN_TENANT_REPORT' }]);
    const withForeign = await ask('the latest report on the Soweto water repairs',
      { session_id: 'shared', client_id: 'client-2' });
    expect(relevanceQueries().map((q) => q.terms)).toEqual(cleanTiers);
    expect(passagesFor(withForeign.system, [target])).toEqual(passagesFor(clean.system, [target]));
    expect(passagesFor(withForeign.system, [target])).toHaveLength(1);
  });

  it('keeps one extraction, one knowledge search, the cap and the lease first', async () => {
    namedCorpus('Eskom load shedding schedule', 'Eskom report on tariffs');
    const input = await ask('the Eskom report on the Eskom load shedding');
    expect(h.extracts).toHaveLength(1);
    expect(h.kbQueries).toHaveLength(1);
    expect(relevanceQueries().length).toBeLessThanOrEqual(4);
    expect(h.events).toEqual(['lease', 'release']);
    expect(Math.ceil(input.system.length / 4) + Math.ceil(input.user.length / 4))
      .toBeLessThanOrEqual(FINAL_INPUT_TOKEN_BUDGET);
  });
});

// ---------------------------------------------------------------------------
// CORPUS-SIZE COVERAGE
//
// Every request below is one this baseline already serves at the original
// one-target/fourteen-competitor shape. Package O's selection rule — keep the
// relaxation that matched FEWER rows — passed the whole suite at that shape and
// delivered other subjects at 1/1 and 2/1, because in a 1/14 fixture the right
// answer is always the smaller set. Relative result size is a property of the
// corpus, not of the request.
//
// These variants are permanent so that no future selection rule can be
// validated against a single corpus composition again.
// ---------------------------------------------------------------------------

const VARIANT_SIZES = [[1, 14], [1, 1], [2, 1]] as const;

const VARIANT_SUPPORTED = [
  { label: 'short report name', question: 'the Report on the World funding',
    name: 'Report on the World', stem: 'World funding' },
  { label: 'short family name', question: 'Focus on the Family funding',
    name: 'Focus on the Family', stem: 'Family funding' },
  { label: 'Soweto repairs', question: 'the latest report on the Soweto water repairs',
    name: 'Soweto water repairs', stem: 'Latest report on Alexandra water repairs' },
  { label: 'P2 gautrain', question: 'the latest report on the Gautrain link',
    name: 'Gautrain link', stem: 'Latest report on the Metro link' },
  { label: 'P3 focus donor', question: 'Focus on the Family donor funding',
    name: 'Focus on the Family', stem: 'Family donor funding' },
] as const;

describe('supported requests hold at every corpus size', () => {
  for (const c of VARIANT_SUPPORTED) {
    for (const [targetCount, competitorCount] of VARIANT_SIZES) {
      it(`${c.label}: relevant ${targetCount}, unrelated ${competitorCount}`, async () => {
        const { targets, decoys } = sizedCorpus(c.name, c.stem, targetCount, competitorCount);
        const { system } = await ask(c.question);
        expect(relevanceQueries().length).toBeLessThanOrEqual(4);
        // Every relevant record is delivered and no unrelated record is.
        expect(passagesFor(system, targets)).toHaveLength(targetCount);
        expect(passagesFor(system, decoys)).toEqual([]);
      });
    }
  }
});

describe('DOCUMENTED FAILURE: corpus size does not rescue the repeated subject word', () => {
  // NOT a feature. R2a fails at every composition, so the defect is recorded
  // per size with the exact number of unrelated passages that reach the answer.
  const ESKOM = { question: 'the Eskom report on the Eskom load shedding',
    name: 'Eskom load shedding schedule', stem: 'Eskom report on tariffs' };
  for (const [targetCount, competitorCount, competing] of [[1, 14, 5], [1, 1, 1], [2, 1, 1]] as const) {
    it(`Eskom load shedding: relevant ${targetCount}, unrelated ${competitorCount}`, async () => {
      const { targets, decoys } = sizedCorpus(ESKOM.name, ESKOM.stem, targetCount, competitorCount);
      const { system } = await ask(ESKOM.question);
      expect(relevanceQueries().length).toBeLessThanOrEqual(4);
      expect(passagesFor(system, targets)).toEqual([]);
      expect(passagesFor(system, decoys)).toHaveLength(competing);
    });
  }
});
