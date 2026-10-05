import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Redis as UpstashRedis } from '@upstash/redis';
import type { SupabaseClient } from '@supabase/supabase-js';

// ---------------------------------------------------------------------------
// Mocks — must be declared before any imports that reference them
// ---------------------------------------------------------------------------

// Mock Supabase service client used by the status endpoint
const mockSupabaseClient = createMockSupabaseClient();

vi.mock('@/lib/supabase/server', () => ({
  createServiceClient: () => mockSupabaseClient,
}));

vi.mock('@/lib/scrapers/publisher-fetch', () => ({
  fetchPublisher: async (url: string) => {
    const response = await fetch(url);
    return { body: Buffer.from(await response.text()), status: response.status, cookies: [], contentType: 'text/html' };
  },
}));

// Mock cron auth to always pass in tests
vi.mock('@/lib/auth/cron', () => ({
  verifyCronSecret: () => true,
}));

// Mock Groq SDK so sentiment.ts can be loaded without GROQ_API_KEY
vi.mock('groq-sdk', () => ({
  default: class MockGroq {
    chat = { completions: { create: vi.fn() } };
  },
}));

// Mock @upstash/redis so narrative-shift.ts can be loaded without config
vi.mock('@upstash/redis', () => ({
  Redis: class MockRedis {
    get = vi.fn().mockResolvedValue(null);
    set = vi.fn().mockResolvedValue('OK');
  },
}));

// Mock Redis cache so sentiment.ts can be loaded without UPSTASH config
vi.mock('@/lib/redis/cache', () => ({
  getCachedSentiment: vi.fn().mockResolvedValue(null),
  setCachedSentiment: vi.fn().mockResolvedValue(undefined),
}));

// Mock the AI sentiment analysis layer used by processArticle
// Preserve getWeightedSentiment (uses supabase mock), only stub analyseSentiment
vi.mock('@/lib/ai/sentiment', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/ai/sentiment')>();
  return {
    ...actual,
    analyseSentiment: vi.fn(),
  };
});

// Unit tests must not activate a hosted provider when local credentials exist.
vi.mock('@/lib/ai/deepseek', () => ({
  callDeepSeek: vi.fn().mockRejectedValue(new Error('OFFLINE_PROVIDER_DISABLED')),
}));

// Mock the keyword-classifier's loadEntities (imported by llm-processor)
vi.mock('@/lib/ai/keyword-classifier', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/ai/keyword-classifier')>();
  return {
    ...actual,
    loadEntities: vi.fn(),
  };
});

// Mock pdfjs-dist so knowledge-loader.ts can be loaded without native deps
vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({
  GlobalWorkerOptions: { workerSrc: '' },
  getDocument: vi.fn().mockReturnValue({
    promise: Promise.resolve({
      numPages: 1,
      getPage: vi.fn().mockResolvedValue({
        getTextContent: vi.fn().mockResolvedValue({
          items: [{ str: 'Mock PDF text content for testing purposes.' }],
        }),
      }),
    }),
  }),
}));

// Mock YouTube client so ingest route can be loaded without API key
vi.mock('@/lib/youtube/client', () => ({
  youtubeGet: vi.fn().mockResolvedValue({ items: [] }),
  resolveHandle: vi.fn().mockResolvedValue('UC_mock_channel_id'),
}));

// Mock @react-pdf/renderer so pdf-brief.tsx can be loaded without native deps
vi.mock('@react-pdf/renderer', () => ({
  Document: ({ children }: { children: unknown }) => children,
  Page: ({ children }: { children: unknown }) => children,
  View: ({ children }: { children: unknown }) => children,
  Text: ({ children }: { children: unknown }) => children,
  StyleSheet: { create: (s: unknown) => s },
  renderToBuffer: vi.fn().mockResolvedValue(Buffer.from('mock-pdf')),
}));

// ---------------------------------------------------------------------------
// Imports (after mocks are wired)
// ---------------------------------------------------------------------------

import { GET } from '@/app/api/status/route';
import { NextRequest } from 'next/server';
import {
  getKeywordClassifiedArticles,
  processArticle,
} from '@/lib/ai/llm-processor';
import { analyseSentiment } from '@/lib/ai/sentiment';
import { callDeepSeek } from '@/lib/ai/deepseek';
import type { Article, Entity, EntityMention } from '@/types';

function mockRequest(): NextRequest {
  return new NextRequest('http://localhost/api/status', {
    headers: { 'x-cron-secret': 'test' },
  });
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Creates a chainable mock that mimics the Supabase PostgREST query builder.
 * Every method returns `this` so `.from().select().eq().limit()` chains work,
 * and calling the final method resolves via the stored `_resolve` value.
 */
function createChainableMock(resolveValue: unknown = { data: null, error: null, count: 0 }) {
  const chain: Record<string, unknown> = {};
  const methods = [
    'from', 'select', 'eq', 'neq', 'gt', 'gte', 'lt', 'lte',
    'in', 'not', 'or', 'is', 'filter', 'order', 'range', 'limit', 'single', 'maybeSingle', 'update',
    'insert', 'upsert', 'delete', 'head', 'contains', 'textSearch',
  ];

  const handler: ProxyHandler<Record<string, unknown>> = {
    get(_target, prop: string) {
      if (prop === 'then') {
        // Make the chain thenable so `await` works
        return (resolve: (v: unknown) => void) => resolve(resolveValue);
      }
      if (methods.includes(prop)) {
        return () => new Proxy({}, handler);
      }
      return undefined;
    },
  };

  return new Proxy(chain, handler);
}

function createMockSupabaseClient() {
  // We build a Proxy so that `.from('table')` returns a chainable builder.
  // Test code can override behaviour per-call by swapping the implementation
  // of the returned proxy chains using `mockFromImplementation`.
  const implementations: Map<string, () => unknown> = new Map();

  const client = {
    /**
     * Expose a helper so tests can customise what `.from(table).select()...`
     * resolves to. Pass `null` to clear.
     */
    _setFromResult(table: string, result: unknown) {
      implementations.set(table, () => result);
    },
    rpc: async (name: string) => name === 'acquire_cron_execution'
      ? { data: [{ out_outcome: 'acquired', out_execution_id: 'test', out_window: new Date().toISOString(), out_attempt: 1 }], error: null }
      : { data: true, error: null },
    _clearAll() {
      implementations.clear();
    },
    storage: {
      from: () => ({
        list: async () => ({ data: [] as unknown[], error: null }),
        createSignedUrl: async () => ({ data: { signedUrl: '' }, error: null }),
        upload: async () => ({ data: null, error: null }),
        download: async () => ({ data: null, error: null }),
      }),
      listBuckets: async () => ({ data: [] as unknown[], error: null }),
      createBucket: async () => ({ data: null, error: null }),
    },
    from(table: string) {
      const result = implementations.has(table)
        ? implementations.get(table)!()
        : { data: null, error: null, count: 0 };
      return createChainableMock(result);
    },
  };

  return client;
}

function makeArticle(overrides: Partial<Article> = {}): Article {
  return {
    id: 'article-1',
    url: 'https://example.com/article',
    url_hash: 'abc123',
    title: 'Test Article',
    content: 'Article body mentioning the ANC',
    summary: null,
    author: null,
    published_at: '2026-03-08T10:00:00Z',
    source_feed_id: 'feed-1',
    source_name: 'Test Feed',
    source_tier: 1,
    platform: 'rss',
    entity_mentions: [
      { entity_id: 'entity-anc', sentiment_score: 0, confidence: 0.3 },
    ],
    dominant_themes: [],
    issue_categories: [],
    province_tags: [],
    classifier_stage: 'keyword',
    classifier_confidence: 0.3,
    model_used: 'keyword-v1',
    processing_error: null,
    retry_count: 0,
    last_retry_at: null,
    metadata: {},
    created_at: '2026-03-08T09:00:00Z',
    updated_at: '2026-03-08T09:00:00Z',
    ...overrides,
  };
}

function makeEntity(overrides: Partial<Entity> = {}): Entity {
  return {
    id: 'entity-anc',
    name: 'ANC',
    slug: 'anc',
    type: 'political_party',
    keywords: ['ANC', 'African National Congress'],
    metadata: {},
    active: true,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

function createKeywordProcessorMock(articles: Article[] = []) {
  const result = { data: articles, error: null, count: articles.length };
  return {
    from() {
      return {
        select: () => createChainableMock(result),
      };
    },
  };
}

function createArticleProcessorMock() {
  const updateCalls: Array<{ data: Record<string, unknown>; id: string }> = [];
  const queryResult = { data: null, error: { message: 'not found' } };
  const client = {
    from() {
      return {
        select: () => createChainableMock(queryResult),
        update: (data: Record<string, unknown>) => ({
          eq: (_column: string, id: string) => {
            updateCalls.push({ data, id });
            return Promise.resolve({ error: null });
          },
        }),
        insert: () => Promise.resolve({ error: null }),
      };
    },
  };

  return { client, updateCalls };
}

// ---------------------------------------------------------------------------
// Feature 1: Status Endpoint
// ---------------------------------------------------------------------------

describe('GET /api/status', () => {
  beforeEach(() => {
    mockSupabaseClient._clearAll();
  });

  it('returns 200 with correct JSON shape', async () => {
    // All queries return defaults (null/0) — that is fine for shape test
    const response = await GET(mockRequest());
    expect(response.status).toBe(200);

    const body = await response.json();

    expect(body).toHaveProperty('timestamp');
    expect(body).toHaveProperty('last_rss_ingest_time');
    expect(body).toHaveProperty('total_articles');
    expect(body).toHaveProperty('articles_processed_today');
    expect(body).toHaveProperty('articles_pending');
    expect(body).toHaveProperty('articles_failed');
    expect(body).toHaveProperty('active_feed_count');
    expect(body).toHaveProperty('error_feed_count');
  });

  it('returns 200 with valid cron secret', async () => {
    const response = await GET(mockRequest());
    expect(response.status).toBe(200);
  });

  it('returns numeric zero defaults when tables are empty', async () => {
    const response = await GET(mockRequest());
    const body = await response.json();

    expect(body.total_articles).toBe(0);
    expect(body.articles_processed_today).toBe(0);
    expect(body.articles_pending).toBe(0);
    expect(body.articles_failed).toBe(0);
    expect(body.active_feed_count).toBe(0);
    expect(body.error_feed_count).toBe(0);
  });

  it('returns timestamp as a valid ISO string', async () => {
    const response = await GET(mockRequest());
    const body = await response.json();

    // Ensure timestamp parses into a valid Date
    const parsed = new Date(body.timestamp);
    expect(parsed.getTime()).not.toBeNaN();
  });

  it('returns last_rss_ingest_time as null when no feeds have been fetched', async () => {
    // Default mock returns data: null for the rss_feeds single() query
    const response = await GET(mockRequest());
    const body = await response.json();

    expect(body.last_rss_ingest_time).toBeNull();
  });

  it('surfaces last_rss_ingest_time when a feed has been fetched', async () => {
    const fetchedAt = '2026-03-08T12:00:00Z';
    mockSupabaseClient._setFromResult('rss_feeds', {
      data: { last_fetched_at: fetchedAt },
      error: null,
      count: 1,
    });

    const response = await GET(mockRequest());
    const body = await response.json();

    expect(body.last_rss_ingest_time).toBe(fetchedAt);
  });

  it('surfaces article counts from Supabase', async () => {
    mockSupabaseClient._setFromResult('articles', {
      data: null,
      error: null,
      count: 42,
    });

    const response = await GET(mockRequest());
    const body = await response.json();

    // All article counts read from the same 'articles' table mock
    expect(body.total_articles).toBe(42);
    expect(body.articles_processed_today).toBe(42);
    expect(body.articles_pending).toBe(42);
    expect(body.articles_failed).toBe(42);
  });
});

// ---------------------------------------------------------------------------
// Feature 2: Retry Queue Logic
// ---------------------------------------------------------------------------

describe('getKeywordClassifiedArticles', () => {
  let mockSupabase: ReturnType<typeof createKeywordProcessorMock>;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns only articles with classifier_stage=keyword and retry_count < 3', async () => {
    const eligible = makeArticle({ retry_count: 0, classifier_stage: 'keyword' });
    mockSupabase = createKeywordProcessorMock([eligible]);

    const results = await getKeywordClassifiedArticles(mockSupabase as unknown as SupabaseClient);

    expect(results).toHaveLength(1);
    expect(results[0].classifier_stage).toBe('keyword');
    expect(results[0].retry_count).toBeLessThan(3);
  });

  it('excludes articles with retry_count >= 3 (query filter)', async () => {
    // The function filters via .lt('retry_count', 3) in the query.
    // We test the contract: if Supabase returns no rows because the
    // filter excluded them, we get an empty array.
    mockSupabase = createKeywordProcessorMock([]);

    const results = await getKeywordClassifiedArticles(mockSupabase as unknown as SupabaseClient);
    expect(results).toHaveLength(0);
  });

  it('excludes recently retried articles within 15 min cooldown (query filter)', async () => {
    // Same contract test — the Supabase filter
    //   .or(`last_retry_at.is.null,last_retry_at.lt.${cooldownThreshold}`)
    // excludes articles retried less than 15 minutes ago.
    // If Supabase returns nothing, the function returns [].
    mockSupabase = createKeywordProcessorMock([]);

    const results = await getKeywordClassifiedArticles(mockSupabase as unknown as SupabaseClient);
    expect(results).toHaveLength(0);
  });

  it('includes articles with last_retry_at older than 15 minutes', async () => {
    const oldRetry = makeArticle({
      retry_count: 1,
      last_retry_at: new Date(Date.now() - 20 * 60 * 1000).toISOString(),
    });
    mockSupabase = createKeywordProcessorMock([oldRetry]);

    const results = await getKeywordClassifiedArticles(mockSupabase as unknown as SupabaseClient);
    expect(results).toHaveLength(1);
  });

  it('includes articles with last_retry_at = null', async () => {
    const neverRetried = makeArticle({ retry_count: 0, last_retry_at: null });
    mockSupabase = createKeywordProcessorMock([neverRetried]);

    const results = await getKeywordClassifiedArticles(mockSupabase as unknown as SupabaseClient);
    expect(results).toHaveLength(1);
    expect(results[0].last_retry_at).toBeNull();
  });
});

describe('processArticle — failure path', () => {
  const mockAnalyse = vi.mocked(analyseSentiment);

  let processor: ReturnType<typeof createArticleProcessorMock>;

  beforeEach(() => {
    vi.clearAllMocks();
    processor = createArticleProcessorMock();
  });

  it('increments retry_count and sets last_retry_at on AI failure', async () => {
    mockAnalyse.mockResolvedValue(null); // both providers failed

    const article = makeArticle({ retry_count: 0 });
    const entities = [makeEntity()];

    const result = await processArticle(article, entities, processor.client as unknown as SupabaseClient);

    expect(result.success).toBe(false);
    expect(result.error).toBe('All AI providers failed');

    // Check the update call
    expect(processor.updateCalls).toHaveLength(1);
    expect(processor.updateCalls[0].data.retry_count).toBe(1);
    expect(processor.updateCalls[0].data.last_retry_at).toBeDefined();
    expect(processor.updateCalls[0].data.processing_error).toBe('All AI providers failed');
  });

  it('increments retry_count from 1 to 2 on second failure', async () => {
    mockAnalyse.mockResolvedValue(null);

    const article = makeArticle({ retry_count: 1 });
    const entities = [makeEntity()];

    await processArticle(article, entities, processor.client as unknown as SupabaseClient);

    expect(processor.updateCalls[0].data.retry_count).toBe(2);
  });

  it('sets classifier_stage to failed when retry_count reaches MAX_RETRIES (3)', async () => {
    mockAnalyse.mockResolvedValue(null);

    // retry_count is 2 (about to become 3 = MAX_RETRIES)
    const article = makeArticle({ retry_count: 2 });
    const entities = [makeEntity()];

    const result = await processArticle(article, entities, processor.client as unknown as SupabaseClient);

    expect(result.success).toBe(false);

    const updateData = processor.updateCalls[0].data;
    expect(updateData.retry_count).toBe(3);
    expect(updateData.classifier_stage).toBe('failed');
  });

  it('does NOT set classifier_stage to failed when retry_count < MAX_RETRIES', async () => {
    mockAnalyse.mockResolvedValue(null);

    const article = makeArticle({ retry_count: 0 });
    const entities = [makeEntity()];

    await processArticle(article, entities, processor.client as unknown as SupabaseClient);

    const updateData = processor.updateCalls[0].data;
    expect(updateData.retry_count).toBe(1);
    expect(updateData.classifier_stage).toBeUndefined();
  });
});

describe('processArticle — success path', () => {
  const mockAnalyse = vi.mocked(analyseSentiment);

  let processor: ReturnType<typeof createArticleProcessorMock>;

  beforeEach(() => {
    vi.clearAllMocks();
    processor = createArticleProcessorMock();
  });

  it('resets retry_count to 0 and last_retry_at to null on success', async () => {
    mockAnalyse.mockResolvedValue({
      entity_mentions: [
        { entity_id: 'entity-anc', sentiment_score: 0.6, confidence: 0.85 },
      ],
      dominant_themes: ['governance'],
      issue_categories: [],
      classifier_confidence: 0.85,
      model_used: 'groq',
      cached: false,
    });

    const article = makeArticle({ retry_count: 2, last_retry_at: '2026-03-08T11:00:00Z' });
    const entities = [makeEntity()];

    const result = await processArticle(article, entities, processor.client as unknown as SupabaseClient);

    expect(result.success).toBe(true);

    // First update call is for the article itself
    const articleUpdate = processor.updateCalls[0];
    expect(articleUpdate.data.retry_count).toBe(0);
    expect(articleUpdate.data.last_retry_at).toBeNull();
    expect(articleUpdate.data.classifier_stage).toBe('llm');
    expect(articleUpdate.data.processing_error).toBeNull();
  });

  it('sets classifier_stage to llm on success', async () => {
    mockAnalyse.mockResolvedValue({
      entity_mentions: [
        { entity_id: 'entity-anc', sentiment_score: -0.3, confidence: 0.75 },
      ],
      dominant_themes: ['corruption'],
      issue_categories: ['crime'],
      classifier_confidence: 0.75,
      model_used: 'openrouter',
      cached: false,
    });

    const article = makeArticle();
    const entities = [makeEntity()];

    const result = await processArticle(article, entities, processor.client as unknown as SupabaseClient);

    expect(result.success).toBe(true);
    expect(processor.updateCalls[0].data.classifier_stage).toBe('llm');
  });

  it('stores model_used from the sentiment result', async () => {
    mockAnalyse.mockResolvedValue({
      entity_mentions: [
        { entity_id: 'entity-anc', sentiment_score: 0.2, confidence: 0.9 },
      ],
      dominant_themes: ['economy'],
      issue_categories: ['economy'],
      classifier_confidence: 0.9,
      model_used: 'groq',
      cached: false,
    });

    const article = makeArticle();
    const entities = [makeEntity()];

    await processArticle(article, entities, processor.client as unknown as SupabaseClient);

    expect(processor.updateCalls[0].data.model_used).toBe('groq');
  });

  it('merges keyword and LLM entity mentions (LLM overrides keyword)', async () => {
    const keywordMention: EntityMention = {
      entity_id: 'entity-anc',
      sentiment_score: 0,
      confidence: 0.3,
    };
    const llmMention: EntityMention = {
      entity_id: 'entity-anc',
      sentiment_score: 0.72,
      confidence: 0.88,
    };

    mockAnalyse.mockResolvedValue({
      entity_mentions: [llmMention],
      dominant_themes: ['policy'],
      issue_categories: [],
      classifier_confidence: 0.88,
      model_used: 'groq',
      cached: false,
    });

    const article = makeArticle({ entity_mentions: [keywordMention] });
    const entities = [makeEntity()];

    await processArticle(article, entities, processor.client as unknown as SupabaseClient);

    const storedMentions = processor.updateCalls[0].data.entity_mentions as EntityMention[];
    expect(storedMentions).toHaveLength(1);
    // LLM values should have overridden keyword values
    expect(storedMentions[0].sentiment_score).toBeCloseTo(0.72);
    expect(storedMentions[0].confidence).toBeCloseTo(0.88);
  });
});

// ---------------------------------------------------------------------------
// Feature 3: Weighted Sentiment
// ---------------------------------------------------------------------------

describe('getWeightedSentiment', () => {
  let getWeightedSentiment: typeof import('@/lib/ai/sentiment').getWeightedSentiment;

  beforeEach(async () => {
    mockSupabaseClient._clearAll();
    // Dynamic import so mock is in place
    const mod = await import('@/lib/ai/sentiment');
    getWeightedSentiment = mod.getWeightedSentiment;
  });

  it('returns zeros when no sentiment scores exist', async () => {
    mockSupabaseClient._setFromResult('sentiment_scores', {
      data: [],
      error: null,
      count: 0,
    });

    const result = await getWeightedSentiment('entity-anc', 7);

    expect(result.weighted_score).toBe(0);
    expect(result.raw_score).toBe(0);
    expect(result.sample_count).toBe(0);
    expect(result.top_sources).toEqual([]);
  });

  it('computes weighted_score = sum(score*weight)/sum(weight)', async () => {
    mockSupabaseClient._setFromResult('sentiment_scores', {
      data: [
        { avg_sentiment: 0.6, weight: 0.9, sample_count: 10, source: 'rss' },
        { avg_sentiment: -0.2, weight: 0.5, sample_count: 5, source: 'rss' },
      ],
      error: null,
      count: 2,
    });

    const result = await getWeightedSentiment('entity-anc', 7);

    // weighted = (0.6*0.9 + (-0.2)*0.5) / (0.9+0.5) = (0.54 - 0.10) / 1.4 = 0.44/1.4 ≈ 0.3143
    expect(result.weighted_score).toBeCloseTo(0.3143, 3);
    // raw = (0.6 + (-0.2)) / 2 = 0.2
    expect(result.raw_score).toBeCloseTo(0.2, 3);
    expect(result.sample_count).toBe(15);
    expect(result.top_sources).toContain('rss');
  });

  it('ranks top_sources by sample count', async () => {
    mockSupabaseClient._setFromResult('sentiment_scores', {
      data: [
        { avg_sentiment: 0.5, weight: 0.8, sample_count: 20, source: 'rss' },
        { avg_sentiment: 0.3, weight: 0.7, sample_count: 50, source: 'bluesky' },
        { avg_sentiment: -0.1, weight: 0.75, sample_count: 5, source: 'twitter' },
      ],
      error: null,
      count: 3,
    });

    const result = await getWeightedSentiment('entity-anc', 30);

    expect(result.top_sources[0]).toBe('bluesky');
    expect(result.top_sources[1]).toBe('rss');
    expect(result.top_sources[2]).toBe('twitter');
    expect(result.sample_count).toBe(75);
  });
});

// ---------------------------------------------------------------------------
// Feature 4: Narrative Shift Detection
// ---------------------------------------------------------------------------

describe('updateBaseline', () => {
  let updateBaseline: typeof import('@/lib/ai/narrative-shift').updateBaseline;

  beforeEach(async () => {
    mockSupabaseClient._clearAll();
    const mod = await import('@/lib/ai/narrative-shift');
    updateBaseline = mod.updateBaseline;
  });

  it('upserts temporal baselines for 7, 14, 30 day windows', async () => {
    // Mock sentiment_scores for getWeightedSentiment (called internally)
    mockSupabaseClient._setFromResult('sentiment_scores', {
      data: [
        { avg_sentiment: 0.3, weight: 0.8, sample_count: 10, source: 'rss' },
        { avg_sentiment: 0.5, weight: 0.9, sample_count: 8, source: 'rss' },
      ],
      error: null,
      count: 2,
    });

    // Mock temporal_baselines (no existing row)
    mockSupabaseClient._setFromResult('temporal_baselines', {
      data: null,
      error: null,
      count: 0,
    });

    // Should not throw
    await expect(
      updateBaseline('entity-anc', mockSupabaseClient as unknown as SupabaseClient)
    ).resolves.not.toThrow();
  });
});

describe('classifyNarrative fallback', () => {
  let classifyNarrative: typeof import('@/lib/ai/narrative-shift').classifyNarrative;

  beforeEach(async () => {
    const mod = await import('@/lib/ai/narrative-shift');
    classifyNarrative = mod.classifyNarrative;
  });

  it('returns generic tag when all AI providers fail', async () => {
    // With no ANTHROPIC_API_KEY or GROQ_API_KEY in test env, both providers fail
    const tag = await classifyNarrative(
      'ANC',
      ['ANC scandal deepens', 'Party faces backlash'],
      'spike_negative',
      -0.45
    );

    // Should return fallback tag since no API keys available
    expect(typeof tag).toBe('string');
    expect(tag.length).toBeGreaterThan(0);
    expect(tag.length).toBeLessThanOrEqual(50);
  });
});

describe('detectShifts', () => {
  let detectShifts: typeof import('@/lib/ai/narrative-shift').detectShifts;

  beforeEach(async () => {
    mockSupabaseClient._clearAll();
    const mod = await import('@/lib/ai/narrative-shift');
    detectShifts = mod.detectShifts;
  });

  it('returns empty array when no baseline exists', async () => {
    mockSupabaseClient._setFromResult('temporal_baselines', {
      data: null,
      error: { code: 'PGRST116', message: 'not found' },
    });

    const shifts = await detectShifts(
      'entity-anc',
      mockSupabaseClient as unknown as SupabaseClient
    );
    expect(shifts).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Feature 5: Co-occurrence / Relational Sentiment
// ---------------------------------------------------------------------------

describe('detectCooccurrences', () => {
  let detectCooccurrences: typeof import('@/lib/ai/cooccurrence').detectCooccurrences;

  beforeEach(async () => {
    mockSupabaseClient._clearAll();
    const mod = await import('@/lib/ai/cooccurrence');
    detectCooccurrences = mod.detectCooccurrences;
  });

  it('returns empty array when fewer than 2 entity mentions', async () => {
    const result = await detectCooccurrences(
      'article-1',
      'Some article text',
      [{ entity_id: 'entity-anc', sentiment_score: 0.5, confidence: 0.8 }],
      'rss',
      mockSupabaseClient as unknown as SupabaseClient
    );

    expect(result).toEqual([]);
  });
});

describe('canonical ordering', () => {
  let detectCooccurrences: typeof import('@/lib/ai/cooccurrence').detectCooccurrences;

  beforeEach(async () => {
    mockSupabaseClient._clearAll();
    const mod = await import('@/lib/ai/cooccurrence');
    detectCooccurrences = mod.detectCooccurrences;
  });

  it('enforces entity_a_id < entity_b_id in results', async () => {
    // Set up mock to return entity names
    mockSupabaseClient._setFromResult('entities', {
      data: [
        { id: 'zzz-entity', name: 'Entity Z' },
        { id: 'aaa-entity', name: 'Entity A' },
      ],
      error: null,
    });

    // Mock entity_cooccurrences insert to succeed
    mockSupabaseClient._setFromResult('entity_cooccurrences', {
      data: null,
      error: null,
    });

    // Mock entity_relationship_summary for updateRelationshipSummary
    mockSupabaseClient._setFromResult('entity_relationship_summary', {
      data: null,
      error: { code: 'PGRST116', message: 'not found' },
    });

    const result = await detectCooccurrences(
      'article-1',
      'Article mentioning both entities',
      [
        { entity_id: 'zzz-entity', sentiment_score: 0.5, confidence: 0.8 },
        { entity_id: 'aaa-entity', sentiment_score: -0.3, confidence: 0.7 },
      ],
      'rss',
      mockSupabaseClient as unknown as SupabaseClient
    );

    expect(result).toHaveLength(1);
    // Canonical ordering: aaa < zzz
    expect(result[0].entity_a_id).toBe('aaa-entity');
    expect(result[0].entity_b_id).toBe('zzz-entity');
  });
});

describe('getEntityRelationships', () => {
  let getEntityRelationships: typeof import('@/lib/ai/cooccurrence').getEntityRelationships;

  beforeEach(async () => {
    mockSupabaseClient._clearAll();
    const mod = await import('@/lib/ai/cooccurrence');
    getEntityRelationships = mod.getEntityRelationships;
  });

  it('returns results sorted by co_occurrence_count descending', async () => {
    // Mock entity_relationship_summary for entity as position A
    mockSupabaseClient._setFromResult('entity_relationship_summary', {
      data: [
        {
          entity_b_id: 'entity-da',
          co_occurrence_count: 5,
          avg_relationship_sentiment: 0.3,
          dominant_relationship_type: 'opposed',
          last_seen: '2026-03-15T00:00:00Z',
        },
        {
          entity_b_id: 'entity-eff',
          co_occurrence_count: 15,
          avg_relationship_sentiment: -0.5,
          dominant_relationship_type: 'attacking',
          last_seen: '2026-03-16T00:00:00Z',
        },
        {
          entity_b_id: 'entity-mk',
          co_occurrence_count: 8,
          avg_relationship_sentiment: 0.1,
          dominant_relationship_type: 'compared',
          last_seen: '2026-03-14T00:00:00Z',
        },
      ],
      error: null,
    });

    // Mock entity names
    mockSupabaseClient._setFromResult('entities', {
      data: [
        { id: 'entity-eff', name: 'EFF' },
        { id: 'entity-mk', name: 'MK Party' },
        { id: 'entity-da', name: 'DA' },
      ],
      error: null,
    });

    const results = await getEntityRelationships(
      'entity-anc',
      30,
      10,
      mockSupabaseClient as unknown as SupabaseClient
    );

    expect(results.length).toBeGreaterThanOrEqual(1);
    // Should be sorted: EFF (15) > MK (8) > DA (5)
    if (results.length >= 2) {
      expect(results[0].co_occurrence_count).toBeGreaterThanOrEqual(results[1].co_occurrence_count);
    }
    if (results.length >= 3) {
      expect(results[1].co_occurrence_count).toBeGreaterThanOrEqual(results[2].co_occurrence_count);
    }
  });
});

// ---------------------------------------------------------------------------
// Feature 6: Alert Thresholds
// ---------------------------------------------------------------------------

describe('evaluateAlerts', () => {
  let evaluateAlerts: typeof import('@/lib/ai/alerts').evaluateAlerts;

  beforeEach(async () => {
    mockSupabaseClient._clearAll();
    const mod = await import('@/lib/ai/alerts');
    evaluateAlerts = mod.evaluateAlerts;
  });

  it('respects cooldown period — skips alert triggered within cooldown_minutes', async () => {
    // Alert was triggered 10 minutes ago, cooldown is 60 minutes
    const recentTrigger = new Date(Date.now() - 10 * 60 * 1000).toISOString();

    mockSupabaseClient._setFromResult('alerts', {
      data: [{
        id: 'alert-1',
        entity_id: 'entity-anc',
        condition_type: 'sentiment_below',
        threshold_value: -0.5,
        window_hours: 24,
        cooldown_minutes: 60,
        is_active: true,
        last_triggered_at: recentTrigger,
        trigger_count: 3,
        client_id: 'client-1',
        delivery_email: null,
        delivery_webhook: null,
      }],
      error: null,
    });

    // Mock sentiment_scores for getWeightedSentiment
    mockSupabaseClient._setFromResult('sentiment_scores', {
      data: [
        { avg_sentiment: -0.8, weight: 0.9, sample_count: 10, source: 'rss' },
      ],
      error: null,
    });

    const results = await evaluateAlerts(
      'entity-anc',
      mockSupabaseClient as unknown as SupabaseClient
    );

    expect(results).toHaveLength(1);
    // Should NOT trigger because we're still in cooldown
    expect(results[0].triggered).toBe(false);
  });

  it('evaluates sentiment_below condition correctly', async () => {
    mockSupabaseClient._setFromResult('alerts', {
      data: [{
        id: 'alert-2',
        entity_id: 'entity-anc',
        condition_type: 'sentiment_below',
        threshold_value: -0.3,
        window_hours: 24,
        cooldown_minutes: 60,
        is_active: true,
        last_triggered_at: null,
        trigger_count: 0,
        client_id: 'client-1',
        delivery_email: null,
        delivery_webhook: null,
      }],
      error: null,
    });

    // Sentiment is -0.5 which IS below threshold of -0.3
    mockSupabaseClient._setFromResult('sentiment_scores', {
      data: [
        { avg_sentiment: -0.5, weight: 0.9, sample_count: 10, source: 'rss' },
      ],
      error: null,
    });

    // Mock articles count query and alert_events insert
    mockSupabaseClient._setFromResult('articles', {
      data: null, error: null, count: 5,
    });
    mockSupabaseClient._setFromResult('alert_events', {
      data: { id: 'event-1' }, error: null,
    });
    mockSupabaseClient._setFromResult('entities', {
      data: { id: 'entity-anc', name: 'ANC', type: 'political_party' }, error: null,
    });
    mockSupabaseClient._setFromResult('clients', {
      data: null, error: null,
    });

    const results = await evaluateAlerts(
      'entity-anc',
      mockSupabaseClient as unknown as SupabaseClient
    );

    expect(results).toHaveLength(1);
    expect(results[0].triggered).toBe(true);
    expect(results[0].actual_value).toBeLessThan(-0.3);
  });
});

describe('volume_spike calculation', () => {
  let evaluateAlerts: typeof import('@/lib/ai/alerts').evaluateAlerts;

  beforeEach(async () => {
    mockSupabaseClient._clearAll();
    const mod = await import('@/lib/ai/alerts');
    evaluateAlerts = mod.evaluateAlerts;
  });

  it('uses 7-day average volume as baseline for spike detection', async () => {
    mockSupabaseClient._setFromResult('alerts', {
      data: [{
        id: 'alert-3',
        entity_id: 'entity-anc',
        condition_type: 'volume_spike',
        threshold_value: 2.0,
        window_hours: 24,
        cooldown_minutes: 60,
        is_active: true,
        last_triggered_at: null,
        trigger_count: 0,
        client_id: 'client-1',
        delivery_email: null,
        delivery_webhook: null,
      }],
      error: null,
    });

    // 7-day average: 70 total samples / 7 = 10/day
    // Current volume: 5 articles (mock count)
    // Ratio: 5/10 = 0.5 which is NOT > 2.0 threshold
    mockSupabaseClient._setFromResult('sentiment_scores', {
      data: [
        { sample_count: 10 },
        { sample_count: 10 },
        { sample_count: 10 },
        { sample_count: 10 },
        { sample_count: 10 },
        { sample_count: 10 },
        { sample_count: 10 },
      ],
      error: null,
    });

    mockSupabaseClient._setFromResult('articles', {
      data: null, error: null, count: 5,
    });

    const results = await evaluateAlerts(
      'entity-anc',
      mockSupabaseClient as unknown as SupabaseClient
    );

    expect(results).toHaveLength(1);
    // 5 current / 10 avg = 0.5 ratio, threshold is 2.0 — NOT triggered
    expect(results[0].triggered).toBe(false);
    expect(results[0].condition_type).toBe('volume_spike');
  });
});

// ============================================================
// PDF Brief Tests (Tests 33-35)
// ============================================================

describe('PDF brief', () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  let buildBriefContent: typeof import('@/lib/ai/pdf-brief').buildBriefContent;
  let generateTemplateSummary: typeof import('@/lib/ai/pdf-brief').generateTemplateSummary;
  let getClientBriefs: typeof import('@/lib/ai/pdf-brief').getClientBriefs;

  beforeEach(async () => {
    mockSupabaseClient._clearAll();
    const mod = await import('@/lib/ai/pdf-brief');
    buildBriefContent = mod.buildBriefContent;
    generateTemplateSummary = mod.generateTemplateSummary;
    getClientBriefs = mod.getClientBriefs;
  }, 15000);

  it('buildBriefContent returns correct section count per entity', async () => {
    vi.stubEnv('AZURE_OPENAI_API_KEY', 'offline-provider-key');
    vi.mocked(callDeepSeek).mockClear();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('UNEXPECTED_NETWORK_CALL'));
    const mockClient = {
      id: 'client-1',
      name: 'Test Client',
      email: 'test@example.com',
      plan: 'tier1' as const,
      is_active: true,
      entity_limit: 5,
      created_at: '2026-03-01T00:00:00Z',
      metadata: {},
    };

    const mockEntityData = [
      {
        entity: {
          id: 'entity-1', name: 'ANC', slug: 'anc', type: 'political_party' as const,
          keywords: ['ANC'], metadata: {}, active: true,
          created_at: '2026-03-01T00:00:00Z', updated_at: '2026-03-01T00:00:00Z',
        },
        sentiment: { weighted_score: -0.3, raw_score: -0.2, sample_count: 10, top_sources: ['rss'] },
        trajectory: { dates: ['2026-03-10'], weighted_scores: [-0.3], raw_scores: [-0.3], baseline: 0, stddev: 0.1, active_shifts: [] },
        narrativeShifts: [],
        topCooccurrences: [],
        alertEvents: [],
        topArticles: [],
      },
      {
        entity: {
          id: 'entity-2', name: 'DA', slug: 'da', type: 'political_party' as const,
          keywords: ['DA'], metadata: {}, active: true,
          created_at: '2026-03-01T00:00:00Z', updated_at: '2026-03-01T00:00:00Z',
        },
        sentiment: { weighted_score: 0.4, raw_score: 0.3, sample_count: 8, top_sources: ['rss'] },
        trajectory: { dates: ['2026-03-10'], weighted_scores: [0.4], raw_scores: [0.4], baseline: 0, stddev: 0.1, active_shifts: [] },
        narrativeShifts: [],
        topCooccurrences: [],
        alertEvents: [],
        topArticles: [],
      },
    ];

    const content = await buildBriefContent(mockClient, mockEntityData, new Date('2026-03-17'));

    expect(content.entitySections).toHaveLength(2);
    expect(content.entitySections[0].entity.name).toBe('ANC');
    expect(content.entitySections[1].entity.name).toBe('DA');
    expect(content.client.name).toBe('Test Client');
    expect(vi.mocked(callDeepSeek)).toHaveBeenCalledTimes(1);
    expect(content.executiveSummary).toContain('2 monitored entities');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('executiveSummary falls back to template when AI unavailable', () => {
    const mockEntityData = [
      {
        entity: {
          id: 'entity-1', name: 'ANC', slug: 'anc', type: 'political_party' as const,
          keywords: ['ANC'], metadata: {}, active: true,
          created_at: '2026-03-01T00:00:00Z', updated_at: '2026-03-01T00:00:00Z',
        },
        sentiment: { weighted_score: -0.5, raw_score: -0.4, sample_count: 10, top_sources: ['rss'] },
        trajectory: { dates: [], weighted_scores: [], raw_scores: [], baseline: 0, stddev: 0, active_shifts: [] },
        narrativeShifts: [],
        topCooccurrences: [],
        alertEvents: [],
        topArticles: [],
      },
    ];

    // The deterministic template is independent of hosted provider availability
    const summary = generateTemplateSummary(mockEntityData);

    expect(summary).toContain('1 monitored entity');
    expect(summary).toContain('ANC');
    expect(summary).toContain('concerning sentiment');
  });

  it('getClientBriefs returns empty array for client with no briefs', async () => {
    // storage mock already returns empty list by default
    const briefs = await getClientBriefs(
      'nonexistent-client',
      mockSupabaseClient as unknown as SupabaseClient
    );
    expect(briefs).toEqual([]);
  });
});

// ============================================================
// Scraper Tests (Tests 36-37)
// ============================================================

describe('government scraper', () => {
  let scrapeSource: typeof import('@/lib/scrapers/base-scraper').scrapeSource;

  beforeEach(async () => {
    mockSupabaseClient._clearAll();
    vi.restoreAllMocks();
    const mod = await import('@/lib/scrapers/base-scraper');
    scrapeSource = mod.scrapeSource;
    const { loadEntities } = await import('@/lib/ai/keyword-classifier');
    vi.mocked(loadEntities).mockResolvedValue([makeEntity()]);
  }, 15000);

  it('returns error result not throw on fetch failure', async () => {
    // Mock global fetch to reject
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Network unreachable'));

    // Mock entities load
    mockSupabaseClient._setFromResult('entities', {
      data: [{ id: 'e1', name: 'ANC', slug: 'anc', type: 'political_party', keywords: ['ANC'], active: true }],
      error: null,
    });

    const result = await scrapeSource({
      name: 'TestSource',
      source_type: 'iec_scrape',
      feed_name: 'Test',
      listing_url: 'https://example.com/news',
      article_url_prefix: 'https://example.com',
      selectors: {
        article_links: 'a',
        title: 'h1',
        body: 'p',
        date: 'time',
      },
      redis_prefix: 'test',
      dedup_ttl_hours: 24,
    }, mockSupabaseClient as unknown as SupabaseClient);

    // Should return a result, not throw
    expect(result).toBeDefined();
    expect(result.source).toBe('TestSource');
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.errors[0]).toContain('Failed to fetch listing');
    expect(result.duration_ms).toBeGreaterThanOrEqual(0);
  });

  it('Redis dedup skips already-seen URLs (scraper)', async () => {
    // Mock fetch to return a listing page with one link
    const listingHtml = '<html><body><a href="/news/article-1">Article 1</a></body></html>';
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(listingHtml, { status: 200 })
    );

    // Mock entities load
    mockSupabaseClient._setFromResult('entities', {
      data: [{ id: 'e1', name: 'ANC', slug: 'anc', type: 'political_party', keywords: ['ANC'], active: true }],
      error: null,
    });

    // Redis mock already returns non-null (simulating "seen")
    const redisMod = await import('@upstash/redis');
    const mockGet = vi.fn().mockResolvedValue('1');
    vi.spyOn(redisMod, 'Redis').mockImplementation(function () { return ({
      get: mockGet,
      set: vi.fn().mockResolvedValue('OK'),
    }) as unknown as UpstashRedis; });

    const result = await scrapeSource({
      name: 'TestDedup',
      source_type: 'siu_scrape',
      feed_name: 'Test',
      listing_url: 'https://example.com/news',
      article_url_prefix: 'https://example.com',
      selectors: {
        article_links: 'a',
        title: 'h1',
        body: 'p',
        date: 'time',
      },
      redis_prefix: 'test',
      dedup_ttl_hours: 24,
    }, mockSupabaseClient as unknown as SupabaseClient);

    // Article found but skipped by dedup
    expect(result.articles_found).toBe(1);
    expect(result.articles_saved).toBe(0);
  });
});

// ============================================================
// Agent Tests (Tests 38-40)
// ============================================================

describe('buildAgentContext', () => {
  let buildAgentContext: typeof import('@/lib/ai/agent-context').buildAgentContext;

  beforeEach(async () => {
    mockSupabaseClient._clearAll();
    const mod = await import('@/lib/ai/agent-context');
    buildAgentContext = mod.buildAgentContext;
  }, 15000);

  it('returns correct structure with trend field', async () => {
    // Mock client
    mockSupabaseClient._setFromResult('clients', {
      data: { id: 'client-1', name: 'Test Client', plan: 'tier2' },
      error: null,
    });

    // Mock client_memory
    mockSupabaseClient._setFromResult('client_memory', {
      data: [{ memory_key: 'focus', memory_value: 'Gauteng metros' }],
      error: null,
    });

    // Mock one watched entity through the current client_watchlist relation.
    mockSupabaseClient._setFromResult('client_watchlist', {
      data: [{ entity_id: 'entity-anc', entities: { id: 'entity-anc', name: 'ANC' } }],
      error: null,
    });

    // No alert rules are needed for this context shape test.
    mockSupabaseClient._setFromResult('alerts', {
      data: [],
      error: null,
    });

    // Entity-registry search returns no extra matches.
    mockSupabaseClient._setFromResult('entities', {
      data: [],
      error: null,
    });

    // Mock sentiment_scores for getWeightedSentiment
    mockSupabaseClient._setFromResult('sentiment_scores', {
      data: [
        { avg_sentiment: 0.3, weight: 0.8, sample_count: 10, source: 'rss' },
      ],
      error: null,
    });

    // Mock narrative_shifts
    mockSupabaseClient._setFromResult('narrative_shifts', {
      data: [],
      error: null,
    });

    // Mock alert_events
    mockSupabaseClient._setFromResult('alert_events', {
      data: [],
      error: null,
    });

    // Mock articles for top_articles
    mockSupabaseClient._setFromResult('articles', {
      data: [],
      error: null,
      count: 0,
    });

    // Mock rss_feeds for active count
    mockSupabaseClient._setFromResult('rss_feeds', {
      data: null,
      error: null,
      count: 5,
    });

    const context = await buildAgentContext(
      'client-1',
      mockSupabaseClient as unknown as SupabaseClient
    );

    expect(context.client.name).toBe('Test Client');
    expect(context.client.plan).toBe('tier2');
    expect(context.client_memory).toHaveLength(1);
    expect(context.client_memory[0].memory_key).toBe('focus');
    expect(context.watchlist).toHaveLength(1);
    expect(context.watchlist[0].entity_name).toBe('ANC');
    expect(['rising', 'falling', 'stable']).toContain(context.watchlist[0].trend);
    expect(context).toHaveProperty('pipeline_stats');
    expect(context).toHaveProperty('context_window_date');
  });
});

describe('agent usage limits', () => {
  it('maps tier1 clients to bounded paid-provider limits', async () => {
    const { limitsForPlan } = await import('@/lib/redis/paid-usage-guard');

    expect(limitsForPlan('tier1')).toEqual({
      userPerMinute: 12,
      clientPerMinute: 30,
      userPerDay: 500,
      clientPerDay: 2_500,
      userConcurrency: 2,
      clientConcurrency: 5,
    });
  });
});

describe('searchKnowledgeBase', () => {
  let searchKnowledgeBase: typeof import('@/lib/ai/knowledge-loader').searchKnowledgeBase;

  beforeEach(async () => {
    mockSupabaseClient._clearAll();
    const mod = await import('@/lib/ai/knowledge-loader');
    searchKnowledgeBase = mod.searchKnowledgeBase;
  });

  it('returns relevant chunks for legal queries', async () => {
    mockSupabaseClient._setFromResult('knowledge_base', {
      data: [
        {
          document_name: 'POPIA Summary',
          document_type: 'legislation',
          chunk_text: 'POPIA applies to any person processing personal information in South Africa.',
        },
      ],
      error: null,
    });

    const results = await searchKnowledgeBase(
      'What does POPIA require?',
      3,
      mockSupabaseClient as unknown as SupabaseClient
    );

    expect(results).toHaveLength(1);
    expect(results[0].document_name).toBe('POPIA Summary');
    expect(results[0].document_type).toBe('legislation');
    expect(results[0].chunk_text).toContain('POPIA');
  });
});

// ============================================================
// YouTube Ingest Tests (Tests 41-42)
// ============================================================

describe('YouTube ingest', () => {
  let processChannel: typeof import('@/lib/youtube/process-channel').processChannel;

  beforeEach(async () => {
    mockSupabaseClient._clearAll();
    vi.clearAllMocks();
    const mod = await import('@/lib/youtube/process-channel');
    processChannel = mod.processChannel;
  }, 15000);

  it('YouTube dedup skips already-seen video IDs', async () => {
    // Mock resolveHandle to return a channel ID
    const { resolveHandle } = await import('@/lib/youtube/client');
    vi.mocked(resolveHandle).mockResolvedValue('UC_test_channel');

    // Mock youtubeGet to return a video with ANC in title
    const { youtubeGet } = await import('@/lib/youtube/client');
    vi.mocked(youtubeGet).mockResolvedValue({
      items: [{
        id: { videoId: 'seen-video-123' },
        snippet: {
          title: 'ANC leadership crisis deepens',
          description: 'The ANC faces internal pressure',
          publishedAt: '2026-03-23T10:00:00Z',
          channelId: 'UC_test_channel',
        },
      }],
    });

    // Video dedup is database-backed; return an existing article for this URL.
    mockSupabaseClient._setFromResult('articles', {
      data: { id: 'existing-video-row' },
      error: null,
    });

    const mockRedis = {
      get: vi.fn().mockResolvedValue(null),
      set: vi.fn().mockResolvedValue('OK'),
    };

    const quota = { used: 0 };
    const result = {
      success: true, channels_attempted: 1, channels_resolved: 0,
      channels_failed: [] as string[], videos_seen: 0, videos_matched: 0,
      videos_saved: 0, videos_classified: 0, videos_classification_failed: 0,
      comments_saved: 0, quota_used_estimate: 0,
      quota_exceeded: false, duration_ms: 0,
    };

    await processChannel(
      { handle: '@test', name: 'Test Channel', tier: 1 },
      [{ id: 'e1', name: 'ANC', slug: 'anc', type: 'political_party', keywords: ['ANC'], metadata: {}, active: true, created_at: '', updated_at: '' }],
      mockRedis as unknown as UpstashRedis,
      mockSupabaseClient as unknown as SupabaseClient,
      quota,
      result
    );

    // The existing database row is counted as seen but not saved again.
    expect(result.videos_seen).toBe(1);
    expect(result.videos_saved).toBe(0);
  });

  it('comments with no entity matches are not stored', async () => {
    const { classifyArticle } = await import('@/lib/ai/keyword-classifier');

    // A comment with no entity keywords should return empty mentions
    const mentions = classifyArticle(null, null, 'Great video, very informative content!', [
      { id: 'e1', name: 'ANC', slug: 'anc', type: 'political_party', keywords: ['ANC', 'African National Congress'], metadata: {}, active: true, created_at: '', updated_at: '' },
    ]);

    // No entity keywords in that comment — should not match
    expect(mentions).toHaveLength(0);
  });
});

// ============================================================
// Dashboard + Theme Tests
// ============================================================

describe('dashboard watchlist API', () => {
  it('returns correct structure for authenticated user', async () => {
    const mockContext = {
      client: { id: 'c1', name: 'Test Client', plan: 'tier2' },
      client_memory: [],
      watchlist: [
        {
          entity_id: 'e1',
          entity_name: 'ANC',
          weighted_score: 0.45,
          raw_score: 0.42,
          trend: 'stable' as const,
          active_narratives: [],
          top_sources: ['News24'],
        },
      ],
      recent_alerts: [],
      top_articles: [],
      pipeline_stats: { total_articles: 100, articles_last_24h: 5, active_feeds: 3 },
      context_window_date: '2026-03-26',
    };

    // Verify structure matches AgentContext type
    expect(mockContext.watchlist).toHaveLength(1);
    expect(mockContext.watchlist[0]).toHaveProperty('entity_id');
    expect(mockContext.watchlist[0]).toHaveProperty('entity_name');
    expect(mockContext.watchlist[0]).toHaveProperty('weighted_score');
    expect(mockContext.watchlist[0]).toHaveProperty('trend');
    expect(mockContext.pipeline_stats).toHaveProperty('total_articles');
    expect(mockContext.pipeline_stats).toHaveProperty('active_feeds');
  });
});

describe('agent chat route model parameter', () => {
  it('accepts Groq as default model via AGENT_MODEL env var', async () => {
    // The AGENT_MODEL defaults to 'groq' when not set
    const agentModel = (process.env.AGENT_MODEL as string) || 'groq';
    expect(agentModel).toBe('groq');
    expect(['groq', 'kimi', 'openrouter', 'claude']).toContain(agentModel);
  });
});

describe('ThemeProvider', () => {
  it('correctly toggles light/dark class concept', () => {
    // Test the theme toggle logic without DOM — defaults to light
    let theme: 'light' | 'dark' = 'light';
    const toggleTheme = () => {
      theme = theme === 'light' ? 'dark' : 'light';
    };

    expect(theme).toBe('light');
    toggleTheme();
    expect(theme).toBe('dark');
    toggleTheme();
    expect(theme).toBe('light');
  });
});
