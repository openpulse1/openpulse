import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Non-leading report wording: preserve named subjects and make unresolved
// retrieval failures explicit. These checks do not claim a framing repair.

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

// The corpus fixtures, the recording database, the real-route call and the
// passage readers are shared with the other named-subject retrieval files.
// The mocks above and every assertion below are this file's own, and the
// network trap still asserts per test that no request left the process.
const {
  afterEachRequest, ask, beforeEachRequest, database, namedCorpus, passagesFor, queryOf, relevanceQueries, selectedUrls,
} = namedRetrieval(h);

beforeEach(beforeEachRequest);
afterEach(afterEachRequest);


type RequestCase = { label: string; question: string; keywords: string | null; name: string; stem: string; delivered: boolean };
const cases: RequestCase[] = [
  {
    "label": "ordinary degraded",
    "question": "the latest report on the Soweto water repairs",
    "name": "Soweto water repairs",
    "stem": "Alexandra water repairs",
    "keywords": null,
    "delivered": true
  },
  {
    "label": "ordinary empty",
    "question": "the latest report on the Soweto water repairs",
    "name": "Soweto water repairs",
    "stem": "Alexandra water repairs",
    "keywords": "",
    "delivered": true
  },
  {
    "label": "ordinary clean",
    "question": "the latest report on the Soweto water repairs",
    "name": "Soweto water repairs",
    "stem": "Alexandra water repairs",
    "keywords": "Soweto water repairs",
    "delivered": true
  },
  {
    "label": "ordinary invented frame",
    "question": "the latest report on the Soweto water repairs",
    "name": "Soweto water repairs",
    "stem": "Alexandra water repairs",
    "keywords": "latest news Soweto water repairs",
    "delivered": true
  },
  {
    "label": "ordinary What is the latest report on the Soweto water repairs?",
    "question": "What is the latest report on the Soweto water repairs?",
    "name": "Soweto water repairs",
    "stem": "Alexandra water repairs",
    "keywords": null,
    "delivered": true
  },
  {
    "label": "ordinary Tell me about the latest report on the Soweto water repairs.",
    "question": "Tell me about the latest report on the Soweto water repairs.",
    "name": "Soweto water repairs",
    "stem": "Alexandra water repairs",
    "keywords": null,
    "delivered": true
  },
  {
    "label": "ordinary the report on the Soweto water repairs",
    "question": "the report on the Soweto water repairs",
    "name": "Soweto water repairs",
    "stem": "Alexandra water repairs",
    "keywords": null,
    "delivered": true
  },
  {
    "label": "ordinary the latest report on Soweto water repairs",
    "question": "the latest report on Soweto water repairs",
    "name": "Soweto water repairs",
    "stem": "Alexandra water repairs",
    "keywords": null,
    "delivered": false
  },
  {
    "label": "ordinary the latest Soweto water repairs",
    "question": "the latest Soweto water repairs",
    "name": "Soweto water repairs",
    "stem": "Alexandra water repairs",
    "keywords": null,
    "delivered": false
  },
  {
    "label": "working the latest on the Soweto water repairs",
    "question": "the latest on the Soweto water repairs",
    "name": "Soweto water repairs",
    "stem": "Alexandra water repairs",
    "keywords": null,
    "delivered": true
  },
  {
    "label": "working What is happening with the Soweto water repairs?",
    "question": "What is happening with the Soweto water repairs?",
    "name": "Soweto water repairs",
    "stem": "Alexandra water repairs",
    "keywords": null,
    "delivered": true
  },
  {
    "label": "working Soweto water repairs",
    "question": "Soweto water repairs",
    "name": "Soweto water repairs",
    "stem": "Alexandra water repairs",
    "keywords": null,
    "delivered": true
  },
  {
    "label": "name Report Africa funding",
    "question": "Report Africa funding",
    "name": "Report Africa funding",
    "stem": "Review Africa funding",
    "keywords": null,
    "delivered": true
  },
  {
    "label": "name What is happening with the Report Africa funding",
    "question": "What is happening with the Report Africa funding",
    "name": "Report Africa funding",
    "stem": "Review Africa funding",
    "keywords": null,
    "delivered": true
  },
  {
    "label": "name Latest Report Africa funding",
    "question": "Latest Report Africa funding",
    "name": "Latest Report Africa funding",
    "stem": "Review Africa funding",
    "keywords": null,
    "delivered": true
  },
  {
    "label": "name What is happening with the Latest Report Africa funding",
    "question": "What is happening with the Latest Report Africa funding",
    "name": "Latest Report Africa funding",
    "stem": "Review Africa funding",
    "keywords": null,
    "delivered": true
  },
  {
    "label": "name Report on the World funding",
    "question": "Report on the World funding",
    "name": "Report on the World funding",
    "stem": "Review on the World funding",
    "keywords": null,
    "delivered": true
  },
  {
    "label": "name What is happening with the Report on the World funding",
    "question": "What is happening with the Report on the World funding",
    "name": "Report on the World funding",
    "stem": "Review on the World funding",
    "keywords": null,
    "delivered": true
  },
  {
    "label": "name Latest Report on the World funding",
    "question": "Latest Report on the World funding",
    "name": "Latest Report on the World funding",
    "stem": "Review on the World funding",
    "keywords": null,
    "delivered": true
  },
  {
    "label": "name What is happening with the Latest Report on the World funding",
    "question": "What is happening with the Latest Report on the World funding",
    "name": "Latest Report on the World funding",
    "stem": "Review on the World funding",
    "keywords": null,
    "delivered": true
  },
  {
    "label": "name Report of the World funding",
    "question": "Report of the World funding",
    "name": "Report of the World funding",
    "stem": "Review of the World funding",
    "keywords": null,
    "delivered": true
  },
  {
    "label": "name What is happening with the Report of the World funding",
    "question": "What is happening with the Report of the World funding",
    "name": "Report of the World funding",
    "stem": "Review of the World funding",
    "keywords": null,
    "delivered": true
  },
  {
    "label": "name Report and the World funding",
    "question": "Report and the World funding",
    "name": "Report and the World funding",
    "stem": "Review and the World funding",
    "keywords": null,
    "delivered": true
  },
  {
    "label": "name What is happening with the Report and the World funding",
    "question": "What is happening with the Report and the World funding",
    "name": "Report and the World funding",
    "stem": "Review and the World funding",
    "keywords": null,
    "delivered": true
  },
  {
    "label": "identical wording names a title",
    "question": "the latest report on the Soweto water repairs",
    "name": "Latest Report on the Soweto water repairs",
    "stem": "Soweto water repairs",
    "keywords": null,
    "delivered": true
  },
  {
    "label": "identical wording names a title, clean",
    "question": "the latest report on the Soweto water repairs",
    "name": "Latest Report on the Soweto water repairs",
    "stem": "Soweto water repairs",
    "keywords": "Latest Report Soweto water repairs",
    "delivered": true
  },
  {
    "label": "lowercase name",
    "question": "the latest report on the world funding",
    "name": "Latest Report on the World funding",
    "stem": "Review on the World funding",
    "keywords": null,
    "delivered": true
  },
  {
    "label": "ordinary competing report records",
    "question": "the latest report on the Soweto water repairs",
    "name": "Soweto water repairs",
    "stem": "Latest report on Alexandra water repairs",
    "keywords": null,
    "delivered": true
  },
  {
    "label": "name with absent requested detail",
    "question": "the Latest Report on the World funding",
    "name": "Latest Report on the World",
    "stem": "World funding",
    "keywords": null,
    "delivered": true
  }
];

async function runCase(c: RequestCase) {
  const { target, decoys } = namedCorpus(c.name, c.stem);
  h.keywords = c.keywords === null ? null : () => c.keywords!;
  const input = await ask(c.question);
  expect(h.extracts).toEqual([c.question]);
  expect(queryOf()).toBe(c.question);
  expect(h.events).toEqual(['lease', 'release']);
  expect(relevanceQueries().length).toBeLessThanOrEqual(4);
  return { ...input, target, decoys };
}

describe('non-leading reporting words retain the identity of named subjects', () => {
  it.each(cases.filter((c) => c.delivered))('$label', async (c) => {
    const { system, target, decoys } = await runCase(c);
    expect(selectedUrls()).toContain(urlOf(target));
    expect(passagesFor(system, [target])).toHaveLength(1);
    expect(passagesFor(system, [target])[0]?.excerpt).toContain('seventeen to three');
    expect(passagesFor(system, decoys)).toEqual([]);
  });
});

// Passing a limit check records the failure; it does not claim that the
// question works. The initial desired-delivery probe fails these nine cases.
describe('DOCUMENTED LIMIT: non-leading report framing still misses its subject', () => {
  it.each(cases.filter((c) => !c.delivered))('$label', async (c) => {
    const { system, target } = await runCase(c);
    expect(selectedUrls()).not.toContain(urlOf(target));
    expect(passagesFor(system, [target])).toEqual([]);
    expect(relevanceQueries().every((q) => !q.ids.includes(target.id))).toBe(true);
  });
});

describe('existing request boundaries around report wording', () => {
  it.each([null, ''])('two independently named subjects retain their passages, extraction=%s', async (keywords) => {
    const { target, decoys } = namedCorpus('Soweto water repairs', 'Alexandra water repairs');
    const rail = article({ id: 'rail-target', title: 'Mabopane rail delays',
      content: 'Mabopane rail delays: technicians replaced the failed signal on Tuesday.',
      published_at: hoursAgo(45), created_at: hoursAgo(45) });
    database([target, rail, ...decoys, ...FILLERS]);
    h.keywords = keywords === null ? null : () => keywords;
    const question = 'the latest report on the Soweto water repairs and the Mabopane rail delays';
    const { system } = await ask(question);
    expect(h.extracts).toEqual([question]);
    expect(relevanceQueries().map((q) => q.terms)).toEqual([
      ['soweto', 'water', 'repairs'], ['mabopane', 'rail', 'delays'],
    ]);
    expect(passagesFor(system, [target, rail])).toHaveLength(2);
    expect(passagesFor(system, [rail])[0]?.excerpt).toContain('replaced the failed signal');
    expect(passagesFor(system, decoys)).toEqual([]);
  });

  it('unrelated stored and browser history cannot change retrieval or delivery', async () => {
    const { target } = namedCorpus('Soweto water repairs', 'Alexandra water repairs');
    const question = 'the latest report on the Soweto water repairs';
    const alone = await ask(question);
    const queries = structuredClone(relevanceQueries());
    h.sessions.set('client-1|report-session', [
      { role: 'user', content: 'What is happening with the Tshwane electricity repairs?' },
      { role: 'assistant', content: 'Unverified prior claim: repairs cost eighteen million.' },
    ]);
    h.sessions.set('client-2|report-session', [{ role: 'assistant', content: 'FOREIGN_TENANT_REPORT' }]);
    const withHistory = await ask(question, { session_id: 'report-session', client_id: 'client-2',
      conversation_history: [{ role: 'assistant', content: 'Browser-only assertion: repairs finished yesterday.' }] });
    expect(h.extracts).toEqual([question]);
    expect(h.sessionReads).toEqual([{ client_id: 'client-1', session_id: 'report-session' }]);
    expect(relevanceQueries()).toEqual(queries);
    // Package N delivers this target; history still supplies nothing and
    // changes nothing, which is what this check guards.
    expect(passagesFor(withHistory.system, [target])).toEqual(passagesFor(alone.system, [target]));
    expect(passagesFor(withHistory.system, [target])).toHaveLength(1);
    expect(deliveredPassages(withHistory.system)).toEqual(deliveredPassages(alone.system));
    expect(withHistory.user).toContain('PRIOR CONVERSATION (reference only');
    expect(withHistory.user).not.toContain('FOREIGN_TENANT_REPORT');
    expect(withHistory.system).not.toContain('eighteen million');
    expect(withHistory.system).not.toContain('repairs finished yesterday');
  });

  it('a named report remains selected with stored and browser history', async () => {
    const { target, decoys } = namedCorpus('Latest Report on the World', 'World funding');
    const question = 'the Latest Report on the World funding';
    const alone = await ask(question);
    const queries = structuredClone(relevanceQueries());
    h.sessions.set('client-1|named-report', [{ role: 'assistant', content: 'Earlier unrelated discussion of water repairs.' }]);
    const withHistory = await ask(question, { session_id: 'named-report',
      conversation_history: [{ role: 'user', content: 'An unrelated question about rail delays.' }] });
    expect(h.extracts).toEqual([question]);
    expect(relevanceQueries()).toEqual(queries);
    expect(passagesFor(withHistory.system, [target])).toEqual(passagesFor(alone.system, [target]));
    expect(passagesFor(withHistory.system, [target])).toHaveLength(1);
    expect(passagesFor(withHistory.system, decoys)).toEqual([]);
  });

  it('an explicit document request keeps its document-only evidence boundary', async () => {
    const { target } = namedCorpus('Soweto water repairs', 'Alexandra water repairs');
    h.chunks = [{ source: 'DA 2024 Election Manifesto', content: 'The document commits to improving municipal water maintenance.' }];
    const { system } = await ask('What does the DA manifesto say about the latest report on the Soweto water repairs?');
    expect(system).toContain('DOCUMENT_EVIDENCE');
    expect(system).toContain('The document commits to improving municipal water maintenance.');
    expect(system).toContain('Answer only from KNOWLEDGE BASE EVIDENCE');
    expect(passagesFor(system, [target])).toEqual([]);
  });
});
