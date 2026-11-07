import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installNetworkTrap, makeSupabase, networkAttempts, type SynthArticle } from './agent-eval/harness';

const sdk = vi.hoisted(() => ({
  send: vi.fn(),
  client: vi.fn(),
  command: vi.fn(),
  destroy: vi.fn(),
  sourceIds: true,
}));

// I mock this boundary in every test, including the real context-builder tests.
vi.mock('@aws-sdk/client-bedrock-agent-runtime', () => ({
  BedrockAgentRuntimeClient: class {
    constructor(config: unknown) { sdk.client(config); }
    send = sdk.send;
    destroy = sdk.destroy;
  },
  RerankCommand: class {
    constructor(public input: Record<string, unknown>) { sdk.command(input); }
  },
}));
vi.mock('node:crypto', async (original) => ({
  ...await original<typeof import('node:crypto')>(),
  randomUUID: () => '7c2cf519-b9cb-4000-8000-000000000001',
}));
vi.mock('@/lib/supabase/server', () => ({
  createServiceClient: () => { throw new Error('A real database client must never be constructed'); },
}));
vi.mock('@/lib/knowledge/extract-keywords', () => ({ extractKeywords: async (query: string) => query }));
vi.mock('@/lib/knowledge/search', async (original) => ({
  ...await original<typeof import('@/lib/knowledge/search')>(),
  searchKnowledgeBaseHybrid: async () => ({
    results: [1, 2].map((n) => ({
      id: sdk.sourceIds ? `chunk-${n}` : undefined,
      source: `Water services record ${n}`,
      source_type: 'official_document',
      content: `Stored water services evidence ${n}.`,
      similarity: 1,
      retrieval_method: 'keyword',
    })),
    sources: ['Water services record 1', 'Water services record 2'],
    vectorAttempted: false, keywordFallbackUsed: false, sourceTitleFallbackUsed: false,
  }),
  searchPmgContent: async () => [{
    id: sdk.sourceIds ? 'pmg-1' : undefined,
    title: 'Water services committee', body: 'Stored committee evidence.',
    content_type: 'committee', committee_name: 'Water services', published_at: '2026-11-03',
    source_url: null, source_attribution: 'CC BY 3.0 ZA', fts_rank: 1,
  }],
}));

import { buildAgentContext } from '@/lib/ai/agent-context';
import { buildSystemPrompt } from '@/lib/ai/agent-prompt';
import { resetRerankClientForTests } from '@/lib/ai/rerank-bedrock';
import { resetShadowAdmissionForTests } from '@/lib/ai/rerank-shadow-admission';

const NOW = Date.parse('2026-11-04T12:00:00Z');
const QUERY = 'What changed in water services today?';
const PASSAGES = [
  { id: 'passage-a', text: 'Stored evidence A.' },
  { id: 'passage-b', text: 'Stored evidence B.' },
  { id: 'passage-c', text: 'Stored evidence C.' },
];
const OPTS = { topN: 3, deadlineMs: 100 };

// I use a dynamic import to expose the missing implementation and the absent
// context hook as separate failing assertions in the first run.
async function rerank(query = QUERY, passages = PASSAGES, opts = OPTS) {
  const { rerankPassages } = await import('@/lib/ai/rerank-bedrock');
  return rerankPassages(query, passages, opts);
}

beforeEach(() => {
  resetRerankClientForTests();
  resetShadowAdmissionForTests();
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.clearAllMocks();
  sdk.sourceIds = true;
  sdk.destroy.mockReset();
  sdk.send.mockReset().mockImplementation(async (command: { input: { sources: unknown[]; rerankingConfiguration: { bedrockRerankingConfiguration: { numberOfResults: number } } } }) => ({
    results: command.input.sources.map((_, index) => ({ index, relevanceScore: (index + 1) / command.input.sources.length }))
      .reverse().slice(0, command.input.rerankingConfiguration.bedrockRerankingConfiguration.numberOfResults),
  }));
  vi.stubEnv('BEDROCK_RERANK_ACCESS_KEY_ID', 'offline-test-access-id');
  vi.stubEnv('BEDROCK_RERANK_SECRET_ACCESS_KEY', 'offline-test-secret');
  vi.stubEnv('OPENPULSE_RERANK', 'off');
  installNetworkTrap();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  expect(networkAttempts()).toEqual([]);
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('rerankPassages through a mocked Bedrock SDK', () => {
  it('returns the model order and scores, uses the pinned region and model, and never mutates passages', async () => {
    sdk.send.mockResolvedValueOnce({ results: [
      { index: 1, relevanceScore: 0.97 },
      { index: 2, relevanceScore: 0.71 },
      { index: 0, relevanceScore: 0.2 },
    ] });
    const original = structuredClone(PASSAGES);
    const result = await rerank();
    expect(result).toEqual({ order: ['passage-b', 'passage-c', 'passage-a'], scores: {
      'passage-b': 0.97, 'passage-c': 0.71, 'passage-a': 0.2,
    }, latencyMs: expect.any(Number) });
    expect(result!.latencyMs).toBeGreaterThanOrEqual(0);
    expect(PASSAGES).toEqual(original);
    expect(sdk.client).toHaveBeenCalledExactlyOnceWith({
      region: 'eu-central-1', maxAttempts: 1,
      credentials: { accessKeyId: 'offline-test-access-id', secretAccessKey: 'offline-test-secret' },
    });
    expect(sdk.command).toHaveBeenCalledExactlyOnceWith({
      queries: [{ type: 'TEXT', textQuery: { text: QUERY } }],
      sources: PASSAGES.map(({ text }) => ({ type: 'INLINE', inlineDocumentSource: { type: 'TEXT', textDocument: { text } } })),
      rerankingConfiguration: { type: 'BEDROCK_RERANKING_MODEL', bedrockRerankingConfiguration: {
        modelConfiguration: { modelArn: 'arn:aws:bedrock:eu-central-1::foundation-model/cohere.rerank-v3-5:0' },
        numberOfResults: 3,
      } },
    });
    expect(sdk.send).toHaveBeenCalledWith(expect.anything(), { abortSignal: expect.any(AbortSignal) });
    expect(sdk.destroy).not.toHaveBeenCalled();
  });

  it('reuses one client across requests and replaces it when the credentials change', async () => {
    await rerank();
    await rerank();
    expect(sdk.client).toHaveBeenCalledOnce();
    expect(sdk.send).toHaveBeenCalledTimes(2);
    vi.stubEnv('BEDROCK_RERANK_SECRET_ACCESS_KEY', 'offline-test-secret-rotated');
    await rerank();
    expect(sdk.client).toHaveBeenCalledTimes(2);
    expect(sdk.destroy).toHaveBeenCalledOnce();
  });

  it('cuts each text to 4000 characters and keeps the input text intact', async () => {
    const passages = [{ id: 'long-a', text: 'A'.repeat(4001) }, { id: 'long-b', text: 'B'.repeat(8000) }];
    await rerank(QUERY, passages, { ...OPTS, topN: 2 });
    const sent = sdk.command.mock.calls[0]![0].sources;
    expect(sent.map((source: { inlineDocumentSource: { textDocument: { text: string } } }) => source.inlineDocumentSource.textDocument.text))
      .toEqual(['A'.repeat(4000), 'B'.repeat(4000)]);
    expect(passages.map(({ text }) => text.length)).toEqual([4001, 8000]);
  });

  it('returns only the requested topN and clamps a topN larger than the pool', async () => {
    expect((await rerank(QUERY, PASSAGES, { ...OPTS, topN: 1 }))?.order).toEqual(['passage-c']);
    expect((await rerank(QUERY, PASSAGES, { ...OPTS, topN: 20 }))?.order).toEqual(['passage-c', 'passage-b', 'passage-a']);
  });

  it('accepts exactly 100 passages', async () => {
    const passages = Array.from({ length: 100 }, (_, n) => ({ id: `p-${n}`, text: `Evidence ${n}` }));
    expect((await rerank(QUERY, passages, { ...OPTS, topN: 100 }))?.order).toHaveLength(100);
    expect(sdk.send).toHaveBeenCalledOnce();
  });

  it.each(['ThrottlingException', 'AccessDeniedException', 'Error'])('returns null on %s without logging the question or the exception message', async (name) => {
    sdk.send.mockRejectedValueOnce(Object.assign(new Error(`${QUERY} private upstream detail`), { name }));
    expect(await rerank()).toBeNull();
    expect(sdk.destroy).not.toHaveBeenCalled();
    expect(JSON.stringify([vi.mocked(console.log).mock.calls, vi.mocked(console.warn).mock.calls, vi.mocked(console.error).mock.calls]))
      .not.toContain(QUERY);
  });

  it.each([true, false])('aborts at the deadline and returns null even if the SDK honours abort = %s', async (honoursAbort) => {
    let signal: AbortSignal | undefined;
    sdk.send.mockImplementationOnce((_command, opts: { abortSignal: AbortSignal }) => {
      signal = opts.abortSignal;
      return new Promise((_resolve, reject) => {
        if (honoursAbort) signal!.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
      });
    });
    const pending = rerank();
    pending.catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(OPTS.deadlineMs);
    expect(await pending).toBeNull();
    expect(signal?.aborted).toBe(true);
    // A timed-out request tears its client down; the next call builds a new one.
    expect(sdk.destroy).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    await rerank();
    expect(sdk.client).toHaveBeenCalledTimes(2);
  });

  it('reports monotonic latency and clears its deadline after success', async () => {
    sdk.send.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      vi.setSystemTime(NOW - 2000);
      return { results: [{ index: 0, relevanceScore: 0.8 }] };
    });
    const pending = rerank(QUERY, PASSAGES, { ...OPTS, topN: 1 });
    pending.catch(() => {});
    await vi.advanceTimersByTimeAsync(25);
    expect((await pending)?.latencyMs).toBe(25);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['BEDROCK_RERANK_ACCESS_KEY_ID', 'BEDROCK_RERANK_SECRET_ACCESS_KEY'])('returns null before creating an SDK client when %s is missing or blank', async (name) => {
    for (const value of [undefined, '', '   ']) {
      vi.stubEnv(name, value);
      expect(await rerank()).toBeNull();
    }
    expect(sdk.client).not.toHaveBeenCalled();
    expect(sdk.send).not.toHaveBeenCalled();
  });

  it('returns null before creating a client for 101 passages', async () => {
    expect(await rerank(QUERY, Array.from({ length: 101 }, (_, n) => ({ id: `p-${n}`, text: 'Evidence' })))).toBeNull();
    expect(sdk.client).not.toHaveBeenCalled();
  });

  it.each([
    { topN: 0, deadlineMs: 100 }, { topN: 1.5, deadlineMs: 100 },
    { topN: 1, deadlineMs: 0 }, { topN: 1, deadlineMs: -1 },
    { topN: 1, deadlineMs: NaN }, { topN: 1, deadlineMs: Infinity },
  ])('does not send an invalid or unbounded request: %j', async (opts) => {
    expect(await rerank(QUERY, PASSAGES, opts)).toBeNull();
    expect(sdk.send).not.toHaveBeenCalled();
  });

  it('does not send an empty query, empty pool or ambiguous passage IDs', async () => {
    expect(await rerank(' ', PASSAGES)).toBeNull();
    expect(await rerank(QUERY, [])).toBeNull();
    expect(await rerank(QUERY, [{ id: '', text: 'Evidence' }])).toBeNull();
    expect(await rerank(QUERY, [PASSAGES[0]!, PASSAGES[0]!])).toBeNull();
    expect(sdk.send).not.toHaveBeenCalled();
  });

  it.each([
    {}, { results: [] }, { results: [{ index: 3, relevanceScore: 0.8 }] },
    { results: [{ index: -1, relevanceScore: 0.8 }] },
    { results: [{ index: 0.5, relevanceScore: 0.8 }] },
    { results: [{ index: 0 }] }, { results: [{ index: 0, relevanceScore: NaN }] },
  ])('returns null for an incomplete or invalid SDK response: %j', async (response) => {
    sdk.send.mockResolvedValueOnce(response);
    expect(await rerank(QUERY, PASSAGES, { ...OPTS, topN: 1 })).toBeNull();
  });

  it('rejects duplicate model indices instead of assigning two scores to one ID', async () => {
    sdk.send.mockResolvedValueOnce({ results: [{ index: 0, relevanceScore: 0.8 }, { index: 0, relevanceScore: 0.7 }] });
    expect(await rerank(QUERY, PASSAGES, { ...OPTS, topN: 2 })).toBeNull();
  });
});

function corpus(): SynthArticle[] {
  return Array.from({ length: 12 }, (_, n) => ({
    ev: `EV-${n}`, id: `article-${n}`, title: `Water services update ${n}`,
    content: `Stored water services passage ${n}.`, source_name: 'Test Wire', platform: n === 11 ? 'bluesky' : 'rss',
    published_at: new Date(NOW - (n === 10 ? 72 * 60 : n + 1) * 60_000).toISOString(),
    created_at: new Date(NOW - (n + 1) * 60_000).toISOString(),
    url: `https://wire.example/a/EV-${n}`, entity_mentions: [],
  }));
}

async function context(question: string | undefined = QUERY) {
  const mock = makeSupabase({ articles: corpus() });
  const result = await buildAgentContext('client-1', question, mock.client as never);
  return { result, reads: mock.log };
}

describe('shadow mode on the real agent and report context path', () => {
  it.each([
    { question: QUERY, includeArticles: true },
    { question: 'Report the water services changes today.', includeArticles: false },
  ])('returns unchanged context while reranking stays pending and logs once after completion for $question', async ({ question, includeArticles }) => {
    const off = await context(question);
    const bedrock = await import('@/lib/ai/rerank-bedrock');
    type Ranked = Awaited<ReturnType<typeof bedrock.rerankPassages>>;
    let finish!: (value: Ranked) => void;
    let rerankSettled = false;
    const pending = new Promise<Ranked>((resolve) => { finish = resolve; }).then((value) => {
      rerankSettled = true;
      return value;
    });
    const rerankSpy = vi.spyOn(bedrock, 'rerankPassages').mockReturnValueOnce(pending);
    const deliveredOrder = [
      ...(includeArticles ? off.result.top_articles.map((article) => `article:${article.id}`) : []),
      'knowledge:chunk-1', 'knowledge:chunk-2', 'pmg:pmg-1',
    ];
    const ranked = { order: [...deliveredOrder].reverse(), scores: {}, latencyMs: 120 };
    const records = () => vi.mocked(console.log).mock.calls.map(([entry]) => entry)
      .filter((entry) => (entry as { event?: string })?.event === 'rerank_shadow');
    vi.stubEnv('OPENPULSE_RERANK', 'shadow');
    let delivered: Awaited<ReturnType<typeof context>> | undefined;
    const building = context(question).then((value) => { delivered = value; return value; });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(rerankSpy).toHaveBeenCalledOnce();
      expect(rerankSettled).toBe(false);
      expect(delivered, 'context must resolve before the pending rerank').toEqual(off);
      expect(records()).toHaveLength(0);
    } finally {
      // I release the observation even when the regression assertion fails.
      finish(ranked);
      await building;
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(rerankSettled).toBe(true);
    expect(records()).toEqual([{
      event: 'rerank_shadow', queryHash: createHash('sha256').update(question).digest('hex'),
      deliveredOrder, rerankOrder: ranked.order, latencyMs: ranked.latencyMs,
    }]);
    expect(delivered).toEqual(off);
    expect(sdk.send).not.toHaveBeenCalled();
  });

  it.each([undefined, 'off', 'on', 'invalid'])('makes no SDK call with OPENPULSE_RERANK=%s', async (mode) => {
    vi.stubEnv('OPENPULSE_RERANK', mode);
    expect((await context()).result.top_articles.length).toBeGreaterThan(0);
    expect(sdk.send).not.toHaveBeenCalled();
    expect(sdk.client).not.toHaveBeenCalled();
  });

  it.each([
    { question: QUERY, includeArticles: true },
    { question: 'Report the water services changes today.', includeArticles: false },
  ])('preserves all context fields, rendered passages and order for $question', async ({ question, includeArticles }) => {
    const off = await context(question);
    expect(off.result.is_document_grounded_query).toBe(!includeArticles);
    const originalPrompt = buildSystemPrompt(off.result, [], 'query', 800);
    vi.stubEnv('OPENPULSE_RERANK', 'shadow');
    const shadow = await context(question);
    expect(shadow).toEqual(off);
    expect(buildSystemPrompt(shadow.result, [], 'query', 800)).toBe(originalPrompt);
    expect(sdk.send).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(0);
    const deliveredOrder = [
      ...(includeArticles ? off.result.top_articles.map((article) => `article:${article.id}`) : []),
      'knowledge:chunk-1', 'knowledge:chunk-2', 'pmg:pmg-1',
    ];
    const record = vi.mocked(console.log).mock.calls.find(([entry]) => (entry as { event?: string })?.event === 'rerank_shadow')?.[0];
    expect(record).toEqual({
      event: 'rerank_shadow', queryHash: createHash('sha256').update(question).digest('hex'),
      deliveredOrder, rerankOrder: [...deliveredOrder].reverse(), latencyMs: expect.any(Number),
    });
    expect(JSON.stringify(record)).not.toContain(question);
    expect(JSON.stringify(record)).not.toContain('Stored ');
    const sources = sdk.command.mock.calls[0]![0].sources;
    expect(sources.map((source: { inlineDocumentSource: { textDocument: { text: string } } }) => source.inlineDocumentSource.textDocument.text)).toEqual([
      ...(includeArticles ? off.result.top_articles.map((article) => article.excerpt) : []),
      ...off.result.knowledge_chunks!.map((chunk) => chunk.chunk_text),
      ...off.result.pmg_records!.map((record) => record.chunk_text),
    ]);
    expect(deliveredOrder).not.toContain('article:article-10');
    expect(deliveredOrder).not.toContain('article:article-11');
  });

  it('keeps document-grounded ranking inside the document and PMG evidence', async () => {
    const question = 'What does the Constitution say about governance?';
    const off = await context(question);
    expect(off.result.is_document_grounded_query).toBe(true);
    vi.stubEnv('OPENPULSE_RERANK', 'shadow');
    const shadow = await context(question);
    expect(shadow).toEqual(off);
    const sources = sdk.command.mock.calls[0]![0].sources;
    expect(sources).toHaveLength(3);
  });

  it('continues with the original evidence on a shadow SDK failure or missing credentials', async () => {
    const off = await context();
    vi.stubEnv('OPENPULSE_RERANK', 'shadow');
    sdk.send.mockRejectedValueOnce(new Error(`${QUERY} private failure detail`));
    expect(await context()).toEqual(off);
    vi.stubEnv('BEDROCK_RERANK_ACCESS_KEY_ID', undefined);
    expect(await context()).toEqual(off);
    const records = vi.mocked(console.log).mock.calls.map(([entry]) => entry)
      .filter((entry) => (entry as { event?: string })?.event === 'rerank_shadow');
    expect(records).toHaveLength(2);
    expect(records.every((entry) => (entry as { rerankOrder: unknown }).rerankOrder === null)).toBe(true);
    expect(JSON.stringify(records)).not.toContain(QUERY);
  });

  const skips = () => vi.mocked(console.log).mock.calls.map(([entry]) => entry)
    .filter((entry) => (entry as { event?: string })?.event === 'rerank_shadow_skipped');

  it('rejects a third concurrent shadow call without waiting and leaves the context unchanged', async () => {
    const off = await context();
    const bedrock = await import('@/lib/ai/rerank-bedrock');
    type Ranked = Awaited<ReturnType<typeof bedrock.rerankPassages>>;
    const finishers: Array<(value: Ranked) => void> = [];
    const rerankSpy = vi.spyOn(bedrock, 'rerankPassages')
      .mockImplementation(() => new Promise<Ranked>((resolve) => { finishers.push(resolve); }));
    vi.stubEnv('OPENPULSE_RERANK', 'shadow');
    try {
      expect(await context()).toEqual(off);
      expect(await context()).toEqual(off);
      expect(rerankSpy).toHaveBeenCalledTimes(2);
      expect(await context()).toEqual(off);
      expect(rerankSpy).toHaveBeenCalledTimes(2);
      expect(skips()).toEqual([{ event: 'rerank_shadow_skipped', reason: 'concurrency' }]);
    } finally {
      finishers.forEach((finish) => finish(null));
      await vi.advanceTimersByTimeAsync(0);
    }
    // Finished calls free their slots.
    expect(await context()).toEqual(off);
    expect(rerankSpy).toHaveBeenCalledTimes(3);
    finishers.forEach((finish) => finish(null));
    await vi.advanceTimersByTimeAsync(0);
  });

  it('makes no call at sampling rate 0 and logs only the reason code', async () => {
    const off = await context();
    vi.stubEnv('OPENPULSE_RERANK', 'shadow');
    vi.stubEnv('OPENPULSE_RERANK_SHADOW_SAMPLE_RATE', '0');
    expect(await context()).toEqual(off);
    await vi.advanceTimersByTimeAsync(0);
    expect(sdk.client).not.toHaveBeenCalled();
    expect(sdk.send).not.toHaveBeenCalled();
    expect(skips()).toEqual([{ event: 'rerank_shadow_skipped', reason: 'sampled_out' }]);
    expect(vi.mocked(console.log).mock.calls.some(([entry]) => (entry as { event?: string })?.event === 'rerank_shadow')).toBe(false);
    expect(JSON.stringify(skips())).not.toContain(QUERY);
  });

  it('stops calling once the cumulative cap is used and keeps delivering the same context', async () => {
    const off = await context();
    vi.stubEnv('OPENPULSE_RERANK', 'shadow');
    vi.stubEnv('OPENPULSE_RERANK_SHADOW_MAX_TOTAL', '1');
    expect(await context()).toEqual(off);
    await vi.advanceTimersByTimeAsync(0);
    expect(await context()).toEqual(off);
    await vi.advanceTimersByTimeAsync(0);
    expect(sdk.send).toHaveBeenCalledOnce();
    expect(skips()).toEqual([{ event: 'rerank_shadow_skipped', reason: 'total_cap' }]);
  });

  it('skips reranking dashboard context without a question', async () => {
    vi.stubEnv('OPENPULSE_RERANK', 'shadow');
    const mock = makeSupabase({ articles: corpus() });
    await buildAgentContext('client-1', undefined, mock.client as never);
    expect(sdk.send).not.toHaveBeenCalled();
  });

  it('uses content hashes for missing source IDs without exposing titles or changing delivered metadata', async () => {
    sdk.sourceIds = false;
    const off = await context();
    vi.stubEnv('OPENPULSE_RERANK', 'shadow');
    expect(await context()).toEqual(off);
    await vi.advanceTimersByTimeAsync(0);
    const record = vi.mocked(console.log).mock.calls.find(([entry]) => (entry as { event?: string })?.event === 'rerank_shadow')?.[0] as { deliveredOrder: string[] };
    expect(record.deliveredOrder.slice(-3)).toEqual([
      expect.stringMatching(/^knowledge:sha256:[a-f0-9]{64}:0$/),
      expect.stringMatching(/^knowledge:sha256:[a-f0-9]{64}:1$/),
      expect.stringMatching(/^pmg:sha256:[a-f0-9]{64}:0$/),
    ]);
    expect(JSON.stringify(record)).not.toContain('Water services record');
    expect(JSON.stringify(record)).not.toContain('Water services committee');
  });
});
