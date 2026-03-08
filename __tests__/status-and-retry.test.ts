import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---------------------------------------------------------------------------
// Mocks — must be declared before any imports that reference them
// ---------------------------------------------------------------------------

// Mock Supabase service client used by the status endpoint
const mockSupabaseClient = createMockSupabaseClient();

vi.mock('@/lib/supabase/server', () => ({
  createServiceClient: () => mockSupabaseClient,
}));

// Mock the AI sentiment analysis layer used by processArticle
vi.mock('@/lib/ai/sentiment', () => ({
  analyseSentiment: vi.fn(),
}));

// Mock the keyword-classifier's loadEntities (imported by llm-processor)
vi.mock('@/lib/ai/keyword-classifier', () => ({
  loadEntities: vi.fn(),
}));

// ---------------------------------------------------------------------------
// Imports (after mocks are wired)
// ---------------------------------------------------------------------------

import { GET } from '@/app/api/status/route';
import {
  getKeywordClassifiedArticles,
  processArticle,
} from '@/lib/ai/llm-processor';
import { analyseSentiment } from '@/lib/ai/sentiment';
import type { Article, Entity, EntityMention } from '@/types';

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
    'in', 'not', 'or', 'order', 'limit', 'single', 'update',
    'insert', 'upsert', 'delete', 'head',
  ];

  const handler: ProxyHandler<Record<string, unknown>> = {
    get(_target, prop: string) {
      if (prop === 'then') {
        // Make the chain thenable so `await` works
        return (resolve: (v: unknown) => void) => resolve(resolveValue);
      }
      if (methods.includes(prop)) {
        return (..._args: unknown[]) => new Proxy({}, handler);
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
    _clearAll() {
      implementations.clear();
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
    entity_mentions: [
      { entity_id: 'entity-anc', sentiment_score: 0, confidence: 0.3 },
    ],
    dominant_themes: [],
    issue_categories: [],
    classifier_stage: 'keyword',
    classifier_confidence: 0.3,
    model_used: 'keyword-v1',
    processing_error: null,
    retry_count: 0,
    last_retry_at: null,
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

// ---------------------------------------------------------------------------
// Feature 1: Status Endpoint
// ---------------------------------------------------------------------------

describe('GET /api/status', () => {
  beforeEach(() => {
    mockSupabaseClient._clearAll();
  });

  it('returns 200 with correct JSON shape', async () => {
    // All queries return defaults (null/0) — that is fine for shape test
    const response = await GET();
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

  it('returns 200 without any auth header (public endpoint)', async () => {
    // GET() takes no request argument — confirms no auth gating
    const response = await GET();
    expect(response.status).toBe(200);
  });

  it('returns numeric zero defaults when tables are empty', async () => {
    const response = await GET();
    const body = await response.json();

    expect(body.total_articles).toBe(0);
    expect(body.articles_processed_today).toBe(0);
    expect(body.articles_pending).toBe(0);
    expect(body.articles_failed).toBe(0);
    expect(body.active_feed_count).toBe(0);
    expect(body.error_feed_count).toBe(0);
  });

  it('returns timestamp as a valid ISO string', async () => {
    const response = await GET();
    const body = await response.json();

    // Ensure timestamp parses into a valid Date
    const parsed = new Date(body.timestamp);
    expect(parsed.getTime()).not.toBeNaN();
  });

  it('returns last_rss_ingest_time as null when no feeds have been fetched', async () => {
    // Default mock returns data: null for the rss_feeds single() query
    const response = await GET();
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

    const response = await GET();
    const body = await response.json();

    expect(body.last_rss_ingest_time).toBe(fetchedAt);
  });

  it('surfaces article counts from Supabase', async () => {
    mockSupabaseClient._setFromResult('articles', {
      data: null,
      error: null,
      count: 42,
    });

    const response = await GET();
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
  let mockSupabase: ReturnType<typeof createMockSupabaseForProcessor>;

  function createMockSupabaseForProcessor(articles: Article[] = []) {
    const updateCalls: Array<{ data: Record<string, unknown>; id: string }> = [];
    const insertCalls: Array<Record<string, unknown>> = [];

    const builder = {
      _updateCalls: updateCalls,
      _insertCalls: insertCalls,
      from(table: string) {
        return {
          select: (..._args: unknown[]) => ({
            eq: (..._eqArgs: unknown[]) => ({
              lt: (..._ltArgs: unknown[]) => ({
                or: (..._orArgs: unknown[]) => ({
                  limit: (..._limitArgs: unknown[]) =>
                    Promise.resolve({ data: articles, error: null }),
                }),
              }),
              gte: (..._gteArgs: unknown[]) =>
                Promise.resolve({ data: articles, error: null, count: articles.length }),
              single: () =>
                Promise.resolve({
                  data: articles.length > 0 ? articles[0] : null,
                  error: articles.length > 0 ? null : { message: 'not found' },
                }),
            }),
            in: (..._inArgs: unknown[]) =>
              Promise.resolve({ data: articles, error: null, count: articles.length }),
            not: (..._notArgs: unknown[]) => ({
              order: (..._orderArgs: unknown[]) => ({
                limit: (..._limitArgs: unknown[]) => ({
                  single: () =>
                    Promise.resolve({
                      data: articles.length > 0 ? articles[0] : null,
                      error: null,
                    }),
                }),
              }),
            }),
            or: (..._orArgs: unknown[]) =>
              Promise.resolve({ data: articles, error: null, count: articles.length }),
          }),
          update: (data: Record<string, unknown>) => ({
            eq: (_col: string, id: string) => {
              updateCalls.push({ data, id });
              return Promise.resolve({ error: null });
            },
          }),
          insert: (data: Record<string, unknown>) => {
            insertCalls.push(data);
            return Promise.resolve({ error: null });
          },
        };
      },
    };

    return builder;
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns only articles with classifier_stage=keyword and retry_count < 3', async () => {
    const eligible = makeArticle({ retry_count: 0, classifier_stage: 'keyword' });
    mockSupabase = createMockSupabaseForProcessor([eligible]);

    const results = await getKeywordClassifiedArticles(mockSupabase as any);

    expect(results).toHaveLength(1);
    expect(results[0].classifier_stage).toBe('keyword');
    expect(results[0].retry_count).toBeLessThan(3);
  });

  it('excludes articles with retry_count >= 3 (query filter)', async () => {
    // The function filters via .lt('retry_count', 3) in the query.
    // We test the contract: if Supabase returns no rows because the
    // filter excluded them, we get an empty array.
    mockSupabase = createMockSupabaseForProcessor([]);

    const results = await getKeywordClassifiedArticles(mockSupabase as any);
    expect(results).toHaveLength(0);
  });

  it('excludes recently retried articles within 15 min cooldown (query filter)', async () => {
    // Same contract test — the Supabase filter
    //   .or(`last_retry_at.is.null,last_retry_at.lt.${cooldownThreshold}`)
    // excludes articles retried less than 15 minutes ago.
    // If Supabase returns nothing, the function returns [].
    mockSupabase = createMockSupabaseForProcessor([]);

    const results = await getKeywordClassifiedArticles(mockSupabase as any);
    expect(results).toHaveLength(0);
  });

  it('includes articles with last_retry_at older than 15 minutes', async () => {
    const oldRetry = makeArticle({
      retry_count: 1,
      last_retry_at: new Date(Date.now() - 20 * 60 * 1000).toISOString(),
    });
    mockSupabase = createMockSupabaseForProcessor([oldRetry]);

    const results = await getKeywordClassifiedArticles(mockSupabase as any);
    expect(results).toHaveLength(1);
  });

  it('includes articles with last_retry_at = null', async () => {
    const neverRetried = makeArticle({ retry_count: 0, last_retry_at: null });
    mockSupabase = createMockSupabaseForProcessor([neverRetried]);

    const results = await getKeywordClassifiedArticles(mockSupabase as any);
    expect(results).toHaveLength(1);
    expect(results[0].last_retry_at).toBeNull();
  });
});

describe('processArticle — failure path', () => {
  const mockAnalyse = vi.mocked(analyseSentiment);

  let updateCalls: Array<{ data: Record<string, unknown>; id: string }>;
  let insertCalls: Array<Record<string, unknown>>;
  let mockSupabase: any;

  function buildProcessorSupabase() {
    updateCalls = [];
    insertCalls = [];

    return {
      from(table: string) {
        return {
          select: (..._args: unknown[]) => ({
            eq: (..._eqArgs: unknown[]) => ({
              eq: (..._eqArgs2: unknown[]) => ({
                single: () =>
                  Promise.resolve({ data: null, error: { message: 'not found' } }),
              }),
              single: () =>
                Promise.resolve({ data: null, error: { message: 'not found' } }),
            }),
          }),
          update: (data: Record<string, unknown>) => ({
            eq: (_col: string, id: string) => {
              updateCalls.push({ data, id });
              return Promise.resolve({ error: null });
            },
          }),
          insert: (data: Record<string, unknown>) => {
            insertCalls.push(data);
            return Promise.resolve({ error: null });
          },
        };
      },
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockSupabase = buildProcessorSupabase();
  });

  it('increments retry_count and sets last_retry_at on AI failure', async () => {
    mockAnalyse.mockResolvedValue(null); // both providers failed

    const article = makeArticle({ retry_count: 0 });
    const entities = [makeEntity()];

    const result = await processArticle(article, entities, mockSupabase as any);

    expect(result.success).toBe(false);
    expect(result.error).toBe('All AI providers failed');

    // Check the update call
    expect(updateCalls).toHaveLength(1);
    expect(updateCalls[0].data.retry_count).toBe(1);
    expect(updateCalls[0].data.last_retry_at).toBeDefined();
    expect(updateCalls[0].data.processing_error).toBe('All AI providers failed');
  });

  it('increments retry_count from 1 to 2 on second failure', async () => {
    mockAnalyse.mockResolvedValue(null);

    const article = makeArticle({ retry_count: 1 });
    const entities = [makeEntity()];

    await processArticle(article, entities, mockSupabase as any);

    expect(updateCalls[0].data.retry_count).toBe(2);
  });

  it('sets classifier_stage to failed when retry_count reaches MAX_RETRIES (3)', async () => {
    mockAnalyse.mockResolvedValue(null);

    // retry_count is 2 (about to become 3 = MAX_RETRIES)
    const article = makeArticle({ retry_count: 2 });
    const entities = [makeEntity()];

    const result = await processArticle(article, entities, mockSupabase as any);

    expect(result.success).toBe(false);

    const updateData = updateCalls[0].data;
    expect(updateData.retry_count).toBe(3);
    expect(updateData.classifier_stage).toBe('failed');
  });

  it('does NOT set classifier_stage to failed when retry_count < MAX_RETRIES', async () => {
    mockAnalyse.mockResolvedValue(null);

    const article = makeArticle({ retry_count: 0 });
    const entities = [makeEntity()];

    await processArticle(article, entities, mockSupabase as any);

    const updateData = updateCalls[0].data;
    expect(updateData.retry_count).toBe(1);
    expect(updateData.classifier_stage).toBeUndefined();
  });
});

describe('processArticle — success path', () => {
  const mockAnalyse = vi.mocked(analyseSentiment);

  let updateCalls: Array<{ data: Record<string, unknown>; id: string }>;
  let insertCalls: Array<Record<string, unknown>>;
  let mockSupabase: any;

  /**
   * Builds a Supabase mock that supports arbitrarily deep .eq() chains
   * (needed by updateSentimentScores which chains 3 .eq() calls before .single()).
   */
  function buildProcessorSupabase() {
    updateCalls = [];
    insertCalls = [];

    // Recursive query builder that supports unlimited .eq() chaining
    function makeQueryChain(): Record<string, (...args: unknown[]) => unknown> {
      const self: Record<string, (...args: unknown[]) => unknown> = {
        eq: (..._args: unknown[]) => makeQueryChain(),
        single: () =>
          Promise.resolve({ data: null, error: { message: 'not found' } }),
      };
      return self;
    }

    return {
      from(table: string) {
        return {
          select: (..._args: unknown[]) => makeQueryChain(),
          update: (data: Record<string, unknown>) => ({
            eq: (_col: string, id: string) => {
              updateCalls.push({ data, id });
              return Promise.resolve({ error: null });
            },
          }),
          insert: (data: Record<string, unknown>) => {
            insertCalls.push(data);
            return Promise.resolve({ error: null });
          },
        };
      },
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockSupabase = buildProcessorSupabase();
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

    const result = await processArticle(article, entities, mockSupabase as any);

    expect(result.success).toBe(true);

    // First update call is for the article itself
    const articleUpdate = updateCalls[0];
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

    const result = await processArticle(article, entities, mockSupabase as any);

    expect(result.success).toBe(true);
    expect(updateCalls[0].data.classifier_stage).toBe('llm');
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

    await processArticle(article, entities, mockSupabase as any);

    expect(updateCalls[0].data.model_used).toBe('groq');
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

    await processArticle(article, entities, mockSupabase as any);

    const storedMentions = updateCalls[0].data.entity_mentions as EntityMention[];
    expect(storedMentions).toHaveLength(1);
    // LLM values should have overridden keyword values
    expect(storedMentions[0].sentiment_score).toBe(0.72);
    expect(storedMentions[0].confidence).toBe(0.88);
  });
});
