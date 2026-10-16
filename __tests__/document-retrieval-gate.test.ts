import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FILTERED_RPC,
  UNFILTERED_RPC,
  buildKnowledgeRows,
  createFakeKnowledgeClient,
  loadCorpusPassages,
  type RecordedQuery,
  type RecordedRpc,
} from './document-retrieval-harness';
import { installNetworkTrap, networkAttempts } from './agent-eval/harness';

// ---------------------------------------------------------------------------
// OFFLINE DOCUMENT-RETRIEVAL GATE
//
// Runs the real lib/knowledge/search.ts assembly over real passages: the
// approved manifesto repairs through the real parser and chunk_text_v1, and
// read-only excerpts of healthy production documents. The expected passage for
// every case was chosen from the source text before retrieval was changed, and
// support is proved only by the delivered CONTENT containing the evidence — a
// matching title, source list or result count is never counted.
//
// What this does NOT establish: semantic embedding quality (vectors are
// supplied), the live keyword extractor (keywords are frozen, in the form the
// extractor returns), or answer quality. See document-retrieval-harness.ts.
// ---------------------------------------------------------------------------

const h = vi.hoisted(() => ({
  current: null as null | { from: (t: string) => unknown; rpc: (n: string, a: Record<string, unknown>) => unknown },
  embedCalls: [] as string[],
  extractCalls: [] as string[],
}));

vi.mock('@supabase/supabase-js', () => ({
  // search.ts caches one client for the process; delegate to the current fake.
  createClient: () => ({
    from: (table: string) => h.current!.from(table),
    rpc: (name: string, args: Record<string, unknown>) => h.current!.rpc(name, args),
  }),
}));
vi.mock('@/lib/knowledge/embed', async () => {
  const harness = await import('./document-retrieval-harness');
  return {
    embedText: async (text: string) => {
      h.embedCalls.push(text);
      return harness.suppliedVector(text);
    },
  };
});
vi.mock('@/lib/knowledge/extract-keywords', () => ({
  // Every case supplies frozen keywords, as the agent does. Reaching the live
  // extractor would be an unexpected provider call.
  extractKeywords: async (question: string) => {
    h.extractCalls.push(question);
    throw new Error('UNEXPECTED_KEYWORD_EXTRACTION');
  },
}));

import { searchKnowledgeBaseHybrid, type KnowledgeDocumentType } from '@/lib/knowledge/search';

const passages = loadCorpusPassages();
const passage = (id: string) => {
  const found = passages.find((p) => p.id === id);
  if (!found) throw new Error(`unknown fixture passage ${id}`);
  return found;
};

let log: Array<RecordedQuery | RecordedRpc> = [];

function useCorpus(options: { filteredRpcAvailable?: boolean; filteredRpcIgnoresFilter?: boolean } = {}) {
  const fake = createFakeKnowledgeClient(buildKnowledgeRows(passages), options);
  h.current = fake.client;
  log = fake.log;
}

beforeEach(() => {
  installNetworkTrap();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  h.embedCalls = [];
  h.extractCalls = [];
  useCorpus();
});
afterEach(() => {
  expect(networkAttempts()).toEqual([]);
  expect(h.extractCalls).toEqual([]);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Production depth for a single-document question (agent-context kbLimit). */
const DOCUMENT_DEPTH = 6;

type Evidence = { passage: string; evidence: string };
type SearchResponse = Awaited<ReturnType<typeof searchKnowledgeBaseHybrid>>;

/** A result supports a claim only if it is that passage AND its delivered
 *  content carries the evidence. */
function delivers(response: SearchResponse, { passage: id, evidence }: Evidence): boolean {
  const p = passage(id);
  if (!p.content.includes(evidence)) throw new Error(`fixture ${id} does not contain its own evidence`);
  return response.results.some(
    (r) => r.source === p.source_title && r.chunk_index === p.chunk_index && r.content.includes(evidence)
  );
}

interface GateCase {
  name: string;
  question: string;
  keywords: string;
  documentTypes?: KnowledgeDocumentType[];
  /** One of these passages must be delivered. */
  anyOf: Evidence[];
}

// Expected passages fixed from the source text before retrieval changed.
const SUPPORTED: GateCase[] = [
  {
    name: 'Patriotic Alliance on the death penalty, against IFP and MK passages that mention it',
    question: 'What is the Patriotic Alliance manifesto position on the death penalty?',
    keywords: 'Patriotic Alliance death penalty',
    anyOf: [{ passage: 'kb-026-5', evidence: 'reintroduce the death penalty in severe cases of murder' }],
  },
  {
    name: 'IFP on loadshedding, against 24 EFF passages carrying a load-shedding banner',
    question: 'What does the IFP manifesto say about loadshedding?',
    keywords: 'IFP loadshedding energy',
    anyOf: [
      { passage: 'kb-024-2', evidence: 'ending loadshedding through a mixed, diversified energy system' },
      { passage: 'kb-024-6', evidence: 'Stabilise the electricity power grid' },
    ],
  },
  {
    name: 'ANC on National Health Insurance, against FF Plus, IFP and Rise Mzansi mentions',
    question: 'What does the ANC manifesto say about National Health Insurance?',
    keywords: 'ANC National Health Insurance',
    anyOf: [
      { passage: 'kb-016-3', evidence: 'implement the National Health Insurance (NHI)' },
      { passage: 'kb-016-14', evidence: 'Implement the National Health Insurance to reduce the cost of medical care' },
    ],
  },
  {
    name: 'EFF on expropriation without compensation, against the MK Party passage',
    question: 'What does the EFF manifesto say about expropriation without compensation?',
    keywords: 'EFF expropriation without compensation',
    // Twelve of the EFF's 140 chunks discuss expropriation. The first pillar
    // (#4) is the party's own statement of the position; #7 and #14 restate it.
    anyOf: [
      { passage: 'kb-021-4', evidence: 'Expropriation of South Africa’s land without compensation for equal redistribution' },
      { passage: 'kb-021-7', evidence: 'the expropriation of land without compensation for equal redistribution' },
      { passage: 'kb-021-14', evidence: 'expropriated without compensation' },
    ],
  },
  {
    name: 'FF Plus on self-determination',
    question: 'What does the FF Plus manifesto say about self-determination?',
    keywords: 'FF Plus self-determination',
    anyOf: [{ passage: 'kb-022-8', evidence: 'the correct forms of self-determination are implemented' }],
  },
  {
    name: 'Al Jama-ah on Muslim marriages',
    question: 'What does the Al Jama-ah manifesto say about Muslim marriages?',
    keywords: 'Al Jama-ah Muslim marriages',
    anyOf: [{ passage: 'kb-018-2', evidence: 'Registration of Muslim Marriages' }],
  },
  {
    name: 'MK Party on the Reserve Bank',
    question: 'What does the MK Party manifesto say about the Reserve Bank?',
    keywords: 'MK Party Reserve Bank',
    anyOf: [{ passage: 'kb-025-0', evidence: 'Nationalising the South African Reserve Bank' }],
  },
  {
    name: 'GOOD on a basic income grant (the repair already in production)',
    question: 'What does the GOOD manifesto propose about a basic income grant?',
    keywords: 'GOOD basic income grant',
    anyOf: [{ passage: 'kb-023-1', evidence: 'A R999 BASIC INCOME GRANT (BIG)' }],
  },
  {
    name: 'ActionSA on illegal immigration (healthy production source)',
    question: "What is ActionSA's manifesto position on illegal immigration?",
    keywords: 'ActionSA illegal immigration',
    anyOf: [{ passage: 'actionsa-132', evidence: 'illegal immigration undermines the rule of law' }],
  },
  {
    name: 'DA on independent power producers (healthy production source)',
    question: 'What does the DA manifesto say about independent power producers?',
    keywords: 'DA independent power producers',
    anyOf: [{ passage: 'da-10', evidence: 'Independent Power Producers (IPPs)' }],
  },
  {
    name: 'Constitution Chapter 9 independence, against the Chapter 8 courts clause',
    question: 'What does Chapter 9 of the Constitution say about the independence of state institutions?',
    keywords: 'Constitution Chapter 9 institutions independent',
    anyOf: [
      { passage: 'constitution-77', evidence: 'These institutions are independent, and subject only to the Constitution and the law' },
    ],
  },
  {
    name: 'POPIA conditions for lawful processing (legal source)',
    question: 'What are the POPIA conditions for lawful processing of personal information?',
    keywords: 'POPIA lawful processing personal information',
    anyOf: [{ passage: 'popia-1', evidence: 'CONDITIONS FOR LAWFUL PROCESSING OF PERSONAL INFORMATION' }],
  },
  {
    name: 'GNU Statement of Intent on sufficient consensus',
    question: 'What does the GNU Statement of Intent say about sufficient consensus?',
    keywords: 'GNU sufficient consensus',
    anyOf: [{ passage: 'gnu-2', evidence: 'the principle of sufficient consensus shall apply' }],
  },
];

describe('supported document questions deliver the evidence (no class filter)', () => {
  it.each(SUPPORTED)('$name', async (c) => {
    const response = await searchKnowledgeBaseHybrid(c.question, DOCUMENT_DEPTH, c.keywords);
    expect(c.anyOf.some((e) => delivers(response, e))).toBe(true);
    expect(response.results.length).toBeLessThanOrEqual(DOCUMENT_DEPTH);
  });

  it('issues the unfiltered RPC with exactly its original arguments', async () => {
    const response = await searchKnowledgeBaseHybrid(SUPPORTED[0].question, DOCUMENT_DEPTH, SUPPORTED[0].keywords);
    const rpcs = log.filter((e): e is RecordedRpc => e.kind === 'rpc');
    expect(rpcs.map((r) => r.name)).toEqual([UNFILTERED_RPC]);
    expect(rpcs[0].argNames).toEqual(['match_count', 'query_embedding', 'query_keywords']);
    // No query path narrows by class when no filter was asked for.
    const selects = log.filter((e): e is RecordedQuery => e.kind === 'select');
    expect(selects.every((q) => !q.filters.some((f) => f.op === 'in' && f.column === 'document_type'))).toBe(true);
    for (const query of selects) expectBoundedCitationLookup(query, response);
  });
});

// ---------------------------------------------------------------------------
// Class filtering
// ---------------------------------------------------------------------------

function expectOnlyTypes(response: SearchResponse, types: string[]) {
  const byTitle = new Map(passages.map((p) => [p.source_title, p.document_type]));
  for (const r of response.results) {
    expect(types).toContain(r.source_type);
    // Cross-check against the corpus, not only the row's own label.
    expect(types).toContain(byTitle.get(r.source));
  }
}

/** Citation lookups may only refetch the selected IDs, never discover more rows. */
function expectBoundedCitationLookup(query: RecordedQuery, response: SearchResponse): boolean {
  const ids = query.filters.find(f => f.op === 'in' && f.column === 'id');
  if (!ids || ids.op !== 'in') return false;
  expect(query.filters).toHaveLength(1);
  expect(ids.values.length).toBeGreaterThan(0);
  expect(ids.values.length).toBeLessThanOrEqual(100);
  expect(new Set(ids.values).size).toBe(ids.values.length);
  for (const id of ids.values) expect(response.results.some(result => result.id === id)).toBe(true);
  return true;
}

/** Discovery queries carry the class filter; citation lookups are bound to their selected results. */
function expectFilterReachedEveryPath(types: string[], response: SearchResponse) {
  const sorted = [...types].sort();
  const selects = log.filter((e): e is RecordedQuery => e.kind === 'select');
  expect(selects.length).toBeGreaterThan(0);
  for (const query of selects) {
    if (expectBoundedCitationLookup(query, response)) continue;
    const filter = query.filters.find((f) => f.op === 'in' && f.column === 'document_type');
    expect(filter, `unfiltered query: ${JSON.stringify(query)}`).toBeDefined();
    expect([...(filter as { values: string[] }).values].sort()).toEqual(sorted);
  }
  const rpcs = log.filter((e): e is RecordedRpc => e.kind === 'rpc');
  expect(rpcs.every((r) => r.name === FILTERED_RPC)).toBe(true);
  for (const r of rpcs) expect([...(r.filterDocumentTypes as string[])].sort()).toEqual(sorted);
}

describe('an explicit class filter bounds every retrieval path', () => {
  it('manifesto-only: IFP loadshedding is delivered and the SONA speech is not', async () => {
    const response = await searchKnowledgeBaseHybrid(
      'What does the IFP manifesto say about loadshedding?', DOCUMENT_DEPTH, 'IFP loadshedding energy',
      { documentTypes: ['manifesto'] }
    );
    expect(delivers(response, { passage: 'kb-024-2', evidence: 'ending loadshedding through a mixed, diversified energy system' })
      || delivers(response, { passage: 'kb-024-6', evidence: 'Stabilise the electricity power grid' })).toBe(true);
    expectOnlyTypes(response, ['manifesto']);
    expectFilterReachedEveryPath(['manifesto'], response);
  });

  it('legislation-only: Chapter 9 is delivered and no manifesto passage is', async () => {
    const response = await searchKnowledgeBaseHybrid(
      SUPPORTED[10].question, DOCUMENT_DEPTH, SUPPORTED[10].keywords, { documentTypes: ['legislation'] }
    );
    expect(delivers(response, SUPPORTED[10].anyOf[0])).toBe(true);
    expectOnlyTypes(response, ['legislation']);
    expectFilterReachedEveryPath(['legislation'], response);
  });

  it('manifesto-only: the Constitution Chapter 9 fallback cannot inject legislation', async () => {
    const response = await searchKnowledgeBaseHybrid(
      SUPPORTED[10].question, DOCUMENT_DEPTH, SUPPORTED[10].keywords, { documentTypes: ['manifesto'] }
    );
    expectOnlyTypes(response, ['manifesto']);
    expectFilterReachedEveryPath(['manifesto'], response);
  });

  it('legislation-only: the manifesto fallback cannot inject a named party manifesto', async () => {
    const response = await searchKnowledgeBaseHybrid(
      'What does the ANC manifesto say about National Health Insurance?', DOCUMENT_DEPTH,
      'ANC National Health Insurance', { documentTypes: ['legislation'] }
    );
    expectOnlyTypes(response, ['legislation']);
    expectFilterReachedEveryPath(['legislation'], response);
  });

  it('speech-only: the vector leg reaches the one speech despite a larger competing class', async () => {
    // 24 EFF manifesto passages carry "load shedding"; unfiltered, they occupy
    // the vector leg's whole 2N window. Filtering after that window would leave
    // nothing — the speech must be ranked within its class.
    const response = await searchKnowledgeBaseHybrid(
      'What did the State of the Nation Address say about load shedding?', DOCUMENT_DEPTH,
      'load shedding days', { documentTypes: ['speech'] }
    );
    const sona = response.results.find((r) => r.source === 'State of the Nation Address 2025');
    expect(sona?.content).toContain('more than 300 days without load shedding');
    expect(sona?.retrieval_method).toBe('vector');
    expectOnlyTypes(response, ['speech']);
    expectFilterReachedEveryPath(['speech'], response);
  });

  it('several classes: GNU is delivered under legislation + policy_document', async () => {
    const response = await searchKnowledgeBaseHybrid(
      SUPPORTED[12].question, DOCUMENT_DEPTH, SUPPORTED[12].keywords,
      { documentTypes: ['legislation', 'policy_document'] }
    );
    expect(delivers(response, SUPPORTED[12].anyOf[0])).toBe(true);
    expectOnlyTypes(response, ['legislation', 'policy_document']);
    expectFilterReachedEveryPath(['legislation', 'policy_document'], response);
  });

  it('a class with no documents returns nothing rather than widening', async () => {
    const response = await searchKnowledgeBaseHybrid(
      'What does the Patriotic Alliance manifesto say about the death penalty?', DOCUMENT_DEPTH,
      'Patriotic Alliance death penalty', { documentTypes: ['ruling'] }
    );
    expect(response.results).toEqual([]);
    expect(response.sources).toEqual([]);
    expectFilterReachedEveryPath(['ruling'], response);
  });

  it('reports the filter it applied', async () => {
    const response = await searchKnowledgeBaseHybrid(
      SUPPORTED[12].question, DOCUMENT_DEPTH, SUPPORTED[12].keywords,
      { documentTypes: ['policy_document', 'legislation', 'policy_document'] }
    );
    expect(response.documentTypeFilter).toEqual(['legislation', 'policy_document']);
    expect(response.filterViolationsDropped).toBe(0);
  });

  it('without a filter the response says so', async () => {
    const response = await searchKnowledgeBaseHybrid(SUPPORTED[0].question, DOCUMENT_DEPTH, SUPPORTED[0].keywords);
    expect(response.documentTypeFilter).toBeNull();
  });
});

describe('an invalid filter is a caller error, raised before any query', () => {
  it.each([
    ['an empty list', []],
    ['an unknown class', ['manifestos']],
    ['a class outside the production vocabulary', ['analysis']],
  ])('%s', async (_label, types) => {
    await expect(
      searchKnowledgeBaseHybrid(SUPPORTED[0].question, DOCUMENT_DEPTH, SUPPORTED[0].keywords, {
        documentTypes: types as KnowledgeDocumentType[],
      })
    ).rejects.toThrow(/INVALID_DOCUMENT_TYPE_FILTER/);
    expect(log).toEqual([]);
    expect(h.embedCalls).toEqual([]);
  });
});

describe('before the filtered RPC is deployed', () => {
  it('a filtered search degrades to its filtered fallbacks and never calls the unfiltered RPC', async () => {
    useCorpus({ filteredRpcAvailable: false });
    const response = await searchKnowledgeBaseHybrid(
      'What does the IFP manifesto say about loadshedding?', DOCUMENT_DEPTH, 'IFP loadshedding energy',
      { documentTypes: ['manifesto'] }
    );
    const rpcs = log.filter((e): e is RecordedRpc => e.kind === 'rpc');
    expect(rpcs.map((r) => r.name)).toEqual([FILTERED_RPC]);
    expect(response.vectorFilterUnavailable).toBe(true);
    expectOnlyTypes(response, ['manifesto']);
    expectFilterReachedEveryPath(['manifesto'], response);
  });

  it('a wrong server function cannot leak another class: the guard drops and reports it', async () => {
    useCorpus({ filteredRpcIgnoresFilter: true });
    const response = await searchKnowledgeBaseHybrid(
      'What did the State of the Nation Address say about load shedding?', DOCUMENT_DEPTH,
      'load shedding days', { documentTypes: ['speech'] }
    );
    expectOnlyTypes(response, ['speech']);
    expect(response.filterViolationsDropped).toBeGreaterThan(0);
  });

  it('an unfiltered search is unaffected by the missing function', async () => {
    useCorpus({ filteredRpcAvailable: false });
    const response = await searchKnowledgeBaseHybrid(SUPPORTED[0].question, DOCUMENT_DEPTH, SUPPORTED[0].keywords);
    expect(delivers(response, SUPPORTED[0].anyOf[0])).toBe(true);
    expect(response.vectorFilterUnavailable).toBe(false);
  });
});

describe('fixture provenance', () => {
  it('every passage records the hash of the whole chunk it was cut from', () => {
    for (const p of passages) {
      expect(p.full_chunk_sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(p.excerpt_offset).toBeGreaterThanOrEqual(0);
      expect(p.content.length).toBeGreaterThan(200);
    }
    expect(new Set(passages.map((p) => p.id)).size).toBe(passages.length);
  });

  it('unequal corpus sizes are real, not incidental', () => {
    const count = (title: string) => passages.filter((p) => p.source_title === title).length;
    expect(count('EFF 2024 Election Manifesto')).toBeGreaterThanOrEqual(20);
    expect(count('IFP 2024 Election Manifesto')).toBeLessThanOrEqual(5);
    expect(passages.filter((p) => p.document_type === 'speech')).toHaveLength(1);
  });
});
