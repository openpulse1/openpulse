import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Entity } from '@/types';

// ---------------------------------------------------------------------------
// The route's LLM fallback previously bound extracted names by substring and
// first token. These tests drive the real route handler with a mocked database
// and classifier and assert that a bare first name is dropped and "ANC" binds
// to the African National Congress rather than to a league. They also assert
// that an unauthenticated request is refused before any downstream work.
// ---------------------------------------------------------------------------

const h = vi.hoisted(() => {
  const state = {
    entities: [] as unknown[],
    updates: [] as { id: string; payload: Record<string, unknown> }[],
    dbCalls: 0,
  };

  const updateBuilder = (payload: Record<string, unknown>) => ({
    eq: (_col: string, id: string) => {
      state.updates.push({ id, payload });
      return Promise.resolve({ error: null });
    },
  });

  const emptyRows = () => Promise.resolve({ data: [], error: null });
  const emptyRange = () => emptyRows();
  const emptyOrder = () => ({ range: emptyRange });
  const emptyIn = () => ({ order: emptyOrder });
  const articleSelect = () => ({ in: emptyIn });

  const entitySelect = () => ({ eq: () => Promise.resolve({ data: state.entities, error: null }) });

  const db = {
    rpc: vi.fn(),
    from(table: string) {
      if (table === 'entities') {
        state.dbCalls++;
        return { select: entitySelect };
      }
      if (table === 'articles') return { select: articleSelect, update: updateBuilder };
      return {};
    },
  };
  return { state, db };
});

vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => h.db }));

const llm = vi.hoisted(() => ({ classifyWithLLM: vi.fn() }));
vi.mock('@/lib/ai/classifier', () => ({
  classifyWithLLM: llm.classifyWithLLM,
  // The route imports only classifyWithLLM from this module.
}));

import { GET, POST } from '@/app/api/backfill/classify/route';

function entity(partial: Partial<Entity> & Pick<Entity, 'id' | 'name'>): Entity {
  return {
    slug: partial.id,
    type: 'person',
    keywords: [],
    metadata: {},
    active: true,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    ...partial,
  };
}

const entities: Entity[] = [
  entity({ id: 'e-anc', name: 'African National Congress', type: 'political_party', keywords: ['corruption'], metadata: { aliases: ['ANC'] } }),
  entity({ id: 'e-ancwl', name: "ANC Women's League", type: 'political_party', keywords: ['water'], metadata: { aliases: ["ANC Women's League"] } }),
  entity({ id: 'e-ancyl', name: 'ANC Youth League', type: 'political_party', keywords: ['water'], metadata: { aliases: ['ANC Youth League'] } }),
  entity({ id: 'e-zuma', name: 'Jacob Zuma', keywords: ['state capture'], metadata: { aliases: ['Zuma'] } }),
  entity({ id: 'e-khawe', name: 'Jacob Khawe', keywords: ['water'], metadata: { aliases: ['Khawe'] } }),
  entity({ id: 'e-mamabolo', name: 'Jacob Mamabolo', keywords: ['corruption'], metadata: { aliases: ['Mamabolo'] } }),
];

// An article that trips the keyword classifier's context gate so the LLM path
// runs, with no entity keyword hit of its own.
const article = {
  id: 'a-1',
  title: 'Coalition talks continue',
  summary: null,
  content: 'The GNU coalition negotiations continued at national level.',
  entity_mentions: [],
  classifier_stage: 'unprocessed',
  published_at: '2026-09-28T00:00:00Z',
};

function request(url = 'http://localhost/api/backfill/classify', headers: Record<string, string> = {}) {
  return { url, headers: { get: (k: string) => headers[k.toLowerCase()] ?? null } } as never;
}

// An articles-table stub that serves the given rows on the route's select
// chain and records update calls.
function articleQuery(data: unknown[]) {
  const rows = () => Promise.resolve({ data, error: null });
  const range = () => rows();
  const order = () => ({ range });
  const inFilter = () => ({ order });
  const select = () => ({ in: inFilter });
  const update = (payload: Record<string, unknown>) => ({
    eq: (_col: string, id: string) => {
      h.state.updates.push({ id, payload });
      return Promise.resolve({ error: null });
    },
  });
  return { select, update };
}

// Serve the gated article from the articles table while leaving the entities
// read on the shared mock. `originalFrom` is captured before patching.
function installArticleStub(row: unknown = article): () => void {
  const originalFrom = h.db.from.bind(h.db);
  h.db.from = ((table: string) => (table === 'articles' ? articleQuery([row]) : originalFrom(table))) as typeof h.db.from;
  return () => {
    h.db.from = originalFrom as typeof h.db.from;
  };
}

beforeEach(() => {
  h.state.entities = entities;
  h.state.updates = [];
  h.state.dbCalls = 0;
  llm.classifyWithLLM.mockReset();
  h.db.rpc.mockReset();
  delete process.env.ENTITY_DISCOVERY_ENABLED;
  delete process.env.CRON_SECRET;
});

describe('automatic internal discovery capture', () => {
  const row = { ...article, platform: 'rss', url: 'https://example.org/news',
    content: 'New Person discussed coalition negotiations.' };
  beforeEach(() => {
    process.env.CRON_SECRET = 'a'.repeat(32);
    process.env.ENTITY_DISCOVERY_ENABLED = 'true';
    llm.classifyWithLLM.mockResolvedValue({ isRelevant: true, entities: ['New Person', 'Absent Person'], sentiment: 0 });
  });

  it('stores only literal unknown names before completing classification', async () => {
    h.db.rpc.mockResolvedValue({ data: { inserted: 1, unchanged: 0 }, error: null });
    const restore = installArticleStub(row);
    try {
      const response = await POST(request(undefined, { 'x-cron-secret': 'a'.repeat(32) }));
      expect(await response.json()).toMatchObject({ discovery_stored: 1, discovery_failed: 0 });
      const [name, args] = h.db.rpc.mock.calls[0];
      expect(name).toBe('stage_entity_discovery_observations');
      expect(args.p_rows).toHaveLength(1);
      expect(args.p_rows[0]).toMatchObject({ name: 'New Person', state: 'unresolved', clientVisible: false,
        sourceRecordId: row.id, sourceUrl: row.url, sourceClass: 'news' });
      expect(h.state.updates[0].payload.entity_mentions).toBeUndefined();
    } finally { restore(); }
  });

  it('leaves the article retryable when staging fails', async () => {
    h.db.rpc.mockResolvedValue({ data: null, error: { message: 'unavailable' } });
    const restore = installArticleStub(row);
    try {
      const response = await POST(request(undefined, { 'x-cron-secret': 'a'.repeat(32) }));
      expect(await response.json()).toMatchObject({ discovery_stored: 0, discovery_failed: 1 });
      expect(h.state.updates).toEqual([]);
    } finally { restore(); }
  });

  it('does not mislabel other source platforms as news', async () => {
    const restore = installArticleStub({ ...row, platform: 'twitter' });
    try {
      await POST(request(undefined, { 'x-cron-secret': 'a'.repeat(32) }));
      expect(h.db.rpc).not.toHaveBeenCalled();
    } finally { restore(); }
  });
});

describe('authorization', () => {
  it('refuses an unauthenticated request with 401 and does no downstream work', async () => {
    process.env.CRON_SECRET = 'a'.repeat(32);
    const res = await GET(request());
    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toEqual({ error: 'Unauthorized' });
    // no database read for entities, no LLM call, no writes
    expect(h.state.dbCalls).toBe(0);
    expect(llm.classifyWithLLM).not.toHaveBeenCalled();
    expect(h.state.updates).toEqual([]);
  });

  it('refuses a wrong secret and issues no work', async () => {
    process.env.CRON_SECRET = 'a'.repeat(32);
    const res = await POST(request('http://localhost/api/backfill/classify', { 'x-cron-secret': 'b'.repeat(32) }));
    expect(res.status).toBe(401);
    expect(h.state.dbCalls).toBe(0);
    expect(llm.classifyWithLLM).not.toHaveBeenCalled();
  });

  it('refuses when no secret is configured at all', async () => {
    const res = await GET(request('http://localhost/api/backfill/classify', { authorization: 'Bearer anything' }));
    expect(res.status).toBe(401);
    expect(h.state.dbCalls).toBe(0);
  });
});

describe('corrected matching on extracted names', () => {
  beforeEach(() => {
    process.env.CRON_SECRET = 'a'.repeat(32);
    llm.classifyWithLLM.mockResolvedValue({ isRelevant: true, entities: ['ANC', 'Jacob'], sentiment: 0.1 });
  });

  it('binds "ANC" to the African National Congress and drops the bare first name', async () => {
    const restore = installArticleStub();
    try {
      const res = await GET(request('http://localhost/api/backfill/classify', { 'x-cron-secret': 'a'.repeat(32) }));
      const body = await res.json();
      expect(res.status).toBe(200);
      expect(body.llm_tagged).toBe(1);
      const write = h.state.updates.find((u) => u.id === 'a-1');
      expect(write).toBeDefined();
      const mentions = write!.payload.entity_mentions as { entity_id: string }[];
      expect(mentions.map((m) => m.entity_id)).toEqual(['e-anc']);
      expect(mentions.map((m) => m.entity_id)).not.toContain('e-ancwl');
      // the bare "Jacob" resolved nothing, so only the ANC mention is present
      expect(mentions).toHaveLength(1);
    } finally {
      restore();
    }
  });

  it('writes no_match and does not invent a binding when nothing exact-matches', async () => {
    llm.classifyWithLLM.mockResolvedValue({ isRelevant: true, entities: ['Jacob', 'Woman'], sentiment: 0 });
    const restore = installArticleStub();
    try {
      const res = await GET(request('http://localhost/api/backfill/classify', { 'x-cron-secret': 'a'.repeat(32) }));
      expect(res.status).toBe(200);
      const write = h.state.updates.find((u) => u.id === 'a-1');
      // the route marks the article no_match rather than binding a wrong entity
      expect(write!.payload.classifier_stage).toBe('no_match');
      expect(write!.payload.entity_mentions).toBeUndefined();
    } finally {
      restore();
    }
  });

  it('never binds an entity from a topic keyword the model returned', async () => {
    // "water" is a keyword on several entities and "corruption" on two; neither
    // may be treated as an identity, so the article stays unmatched.
    llm.classifyWithLLM.mockResolvedValue({ isRelevant: true, entities: ['water', 'corruption'], sentiment: 0 });
    const restore = installArticleStub();
    try {
      const res = await GET(request('http://localhost/api/backfill/classify', { 'x-cron-secret': 'a'.repeat(32) }));
      expect(res.status).toBe(200);
      const write = h.state.updates.find((u) => u.id === 'a-1');
      expect(write!.payload.classifier_stage).toBe('no_match');
      expect(write!.payload.entity_mentions).toBeUndefined();
    } finally {
      restore();
    }
  });
});
