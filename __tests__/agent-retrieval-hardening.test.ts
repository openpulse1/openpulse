import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  installNetworkTrap, networkAttempts, makeSupabase,
  type Corpus, type SynthArticle, type Ev,
} from './agent-eval/harness';

// ---------------------------------------------------------------------------
// STEP 1B — harness correctness and boundary proofs.
//
// These do not measure retrieval quality. They prove the offline rig itself is
// trustworthy: that ordering precedence, null placement, tenant filtering and
// the network trap behave the way production would, so the baseline in
// agent-retrieval-baseline.test.ts means what it claims.
// ---------------------------------------------------------------------------

const h = vi.hoisted(() => ({ chunks: [] as Array<{ ev: string; source: string; content: string }> }));

vi.mock('@/lib/knowledge/search', async (io) => {
  const actual = await io<typeof import('@/lib/knowledge/search')>();
  return {
    ...actual,
    searchKnowledgeBaseHybrid: async (_q: string, limit: number) => ({
      results: h.chunks.slice(0, limit).map((c) => ({
        content: `ev:${c.ev} ${c.content}`, source: c.source, source_type: 'manifesto', section: undefined,
      })),
      sources: [...new Set(h.chunks.map((c) => c.source))],
      vectorAttempted: false, keywordFallbackUsed: true, sourceTitleFallbackUsed: false,
    }),
    searchPmgContent: async () => [],
  };
});
vi.mock('@/lib/knowledge/extract-keywords', () => ({ extractKeywords: async (q: string) => q }));

import { buildAgentContext } from '@/lib/ai/agent-context';
import { buildSystemPrompt } from '@/lib/ai/agent-prompt';

/** 2026-09-05 00:30 SAST is still 2026-09-04 22:30 UTC. */
const SAST_JUST_AFTER_MIDNIGHT = Date.parse('2026-09-04T22:30:00.000Z');
/** 2026-09-04 23:30 SAST is 2026-09-04 21:30 UTC — same calendar day both ways. */
const SAST_JUST_BEFORE_MIDNIGHT = Date.parse('2026-09-04T21:30:00.000Z');

let evSeq = 0;
function art(over: Partial<SynthArticle> & { ev: Ev; host?: string }, now: number): SynthArticle {
  evSeq += 1;
  const hasPublished = Object.prototype.hasOwnProperty.call(over, 'published_at');
  const published = hasPublished ? over.published_at ?? null : new Date(now - 3_600_000).toISOString();
  return {
    id: over.id ?? `a-${evSeq}`,
    title: over.title ?? 'Report',
    content: 'Body.',
    source_name: over.source_name ?? 'Source',
    platform: over.platform ?? 'rss',
    published_at: published,
    created_at: over.created_at ?? published ?? new Date(now - 3_600_000).toISOString(),
    url: `https://${over.host ?? 'pub.example'}/a/${over.ev}`,
    issue_categories: [], dominant_themes: [],
    entity_mentions: over.entity_mentions ?? [], province_tags: over.province_tags ?? [],
    ev: over.ev,
  };
}

beforeEach(() => {
  installNetworkTrap();
  h.chunks = []; evSeq = 0;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

// ===========================================================================

describe('mock fidelity — ordering', () => {
  it('honours multi-column precedence: published_at is primary, created_at breaks ties', async () => {
    const NOW = SAST_JUST_BEFORE_MIDNIGHT;
    vi.useFakeTimers(); vi.setSystemTime(NOW);
    const pub = new Date(NOW - 3_600_000).toISOString();
    // Identical published_at; created_at is the only discriminator.
    const older = art({ ev: 'ORD-OLD', published_at: pub, created_at: new Date(NOW - 9_000_000).toISOString() }, NOW);
    const newer = art({ ev: 'ORD-NEW', published_at: pub, created_at: new Date(NOW - 60_000).toISOString() }, NOW);
    const { client } = makeSupabase({ articles: [older, newer] });
    const ctx = await buildAgentContext('client-1', 'routine question', client as never);

    const urls = ctx.top_articles.map((a) => a.url ?? '');
    expect(urls[0]).toContain('/a/ORD-NEW');   // tie broken by created_at desc
    expect(urls[1]).toContain('/a/ORD-OLD');
  });

  it('places explicit NULL publication dates last WITHIN the query', async () => {
    const NOW = SAST_JUST_BEFORE_MIDNIGHT;
    // Query-level check against the mock itself: nullsFirst:false must put a
    // NULL publication date last, which is what the production query asks for.
    const undated = art({ ev: 'ORD-NULL', published_at: null, created_at: new Date(NOW - 60_000).toISOString() }, NOW);
    expect(undated.published_at).toBeNull();   // the helper preserves explicit null
    const dated = art({ ev: 'ORD-DATED', published_at: new Date(NOW - 7_200_000).toISOString() }, NOW);

    const { client } = makeSupabase({ articles: [undated, dated] });
    const res = await client.from('articles').select('*')
      .order('published_at', { ascending: false, nullsFirst: false })
      .order('created_at', { ascending: false })
      .limit(50) as { data: SynthArticle[]; error: unknown };

    expect(res.data[0]!.ev).toBe('ORD-DATED');
    expect(res.data[1]!.ev).toBe('ORD-NULL');
  });

  it('BASELINE DEBT: the merge step re-ranks an undated article by created_at', async () => {
    const NOW = SAST_JUST_BEFORE_MIDNIGHT;
    vi.useFakeTimers(); vi.setSystemTime(NOW);
    const undated = art({ ev: 'ORD-NULL', published_at: null, created_at: new Date(NOW - 60_000).toISOString() }, NOW);
    const dated = art({ ev: 'ORD-DATED', published_at: new Date(NOW - 7_200_000).toISOString() }, NOW);

    const { client } = makeSupabase({ articles: [undated, dated] });
    const ctx = await buildAgentContext('client-1', 'routine question', client as never);
    const urls = ctx.top_articles.map((a) => a.url ?? '');

    // The query orders NULLs last, but dedupeSortArticles (agent-context.ts:127)
    // re-sorts the merged set on `published_at ?? created_at`. An undated row is
    // therefore ranked by when WE stored it, and outranks an article a publisher
    // actually released more recently. Recorded as debt, not accepted behaviour.
    expect(urls[0]).toContain('/a/ORD-NULL');
    expect(urls[1]).toContain('/a/ORD-DATED');
  });

  it('resolves a conflicting published/created pair by published_at', async () => {
    const NOW = SAST_JUST_BEFORE_MIDNIGHT;
    vi.useFakeTimers(); vi.setSystemTime(NOW);
    // Published later but created earlier, and the reverse. published_at wins.
    const a = art({ ev: 'CONF-A', published_at: new Date(NOW - 3_600_000).toISOString(), created_at: new Date(NOW - 600_000).toISOString() }, NOW);
    const b = art({ ev: 'CONF-B', published_at: new Date(NOW - 600_000).toISOString(), created_at: new Date(NOW - 3_600_000).toISOString() }, NOW);
    const { client } = makeSupabase({ articles: [a, b] });
    const ctx = await buildAgentContext('client-1', 'routine question', client as never);
    expect(ctx.top_articles[0]?.url).toContain('/a/CONF-B');
  });
});

describe('mock fidelity — the select list is a contract', () => {
  it('an id-only selection cannot return content', async () => {
    const { client } = makeSupabase({
      articles: [art({ ev: 'SEL-1', content: 'SECRET BODY TEXT' } as never, Date.now())],
    });
    const res = await client.from('articles').select('id') as { data: Array<Record<string, unknown>> };
    expect(res.data).toHaveLength(1);
    expect(res.data[0]!.id).toBeDefined();
    // A test must never be able to rely on a column production did not ask for.
    expect(res.data[0]).not.toHaveProperty('content');
    expect(res.data[0]).not.toHaveProperty('summary');
    expect(res.data[0]).not.toHaveProperty('title');
    expect(JSON.stringify(res.data)).not.toContain('SECRET BODY TEXT');
  });

  it('returns exactly the named columns, and every column for select("*")', async () => {
    const { client } = makeSupabase({ articles: [art({ ev: 'SEL-2' }, Date.now())] });
    const named = await client.from('articles').select('id, title, content') as { data: Array<Record<string, unknown>> };
    expect(Object.keys(named.data[0]!).sort()).toEqual(['content', 'ev', 'id', 'title']);

    const all = await client.from('articles').select('*') as { data: Array<Record<string, unknown>> };
    expect(all.data[0]).toHaveProperty('published_at');
    expect(all.data[0]).toHaveProperty('province_tags');
  });
});

describe('mock fidelity — filters and ordering precede limits', () => {
  it('a province match beyond the newest 50 unfiltered rows survives the limit', async () => {
    const NOW = SAST_JUST_BEFORE_MIDNIGHT;
    // Sixty newer untagged rows, then the tagged one. Under call-order
    // evaluation the limit slices the newest fifty and the match disappears;
    // PostgREST filters first, so it must survive.
    const filler = Array.from({ length: 60 }, (_, i) =>
      art({ ev: `LIM-${i}`, published_at: new Date(NOW - (i + 1) * 60_000).toISOString() }, NOW));
    const tagged = art({
      ev: 'LIM-TARGET', province_tags: ['limpopo'],
      published_at: new Date(NOW - 200 * 60_000).toISOString(),
    }, NOW);

    const { client } = makeSupabase({ articles: [...filler, tagged] });
    // Chained exactly as production does it: limit BEFORE the filter.
    const res = await client.from('articles').select('*')
      .order('published_at', { ascending: false, nullsFirst: false })
      .limit(50)
      .filter('province_tags', 'ov', '{limpopo}') as { data: SynthArticle[] };

    expect(res.data).toHaveLength(1);
    expect(res.data[0]!.ev).toBe('LIM-TARGET');
  });

  it('gives the same result whichever order the caller chains', async () => {
    const NOW = SAST_JUST_BEFORE_MIDNIGHT;
    const rows = Array.from({ length: 10 }, (_, i) =>
      art({ ev: `ORD-${i}`, platform: i % 2 === 0 ? 'rss' : 'bluesky',
            published_at: new Date(NOW - i * 60_000).toISOString() }, NOW));
    const { client: c1 } = makeSupabase({ articles: rows });
    const { client: c2 } = makeSupabase({ articles: rows });

    const limitFirst = await c1.from('articles').select('*')
      .order('published_at', { ascending: false }).limit(3).neq('platform', 'bluesky') as { data: SynthArticle[] };
    const filterFirst = await c2.from('articles').select('*')
      .neq('platform', 'bluesky').order('published_at', { ascending: false }).limit(3) as { data: SynthArticle[] };

    expect(limitFirst.data.map((r) => r.ev)).toEqual(filterFirst.data.map((r) => r.ev));
    expect(limitFirst.data).toHaveLength(3);
    expect(limitFirst.data.every((r) => r.platform !== 'bluesky')).toBe(true);
  });
});

describe('mock fidelity — unsupported operations fail loudly', () => {
  it('throws rather than silently ignoring an unmodelled operator', () => {
    const { client } = makeSupabase({ articles: [] });
    const q = client.from('articles').select('*');
    expect(() => q.or('a.eq.1')).toThrow(/MOCK_UNSUPPORTED_OP/);
    expect(() => q.textSearch('title', 'x')).toThrow(/MOCK_UNSUPPORTED_OP/);
  });

  it('throws on an unmodelled filter operator', () => {
    const { client } = makeSupabase({ articles: [] });
    const q = client.from('articles').select('*');
    expect(() => q.filter('title', 'like', 'x')).toThrow(/MOCK_UNSUPPORTED_OP/);
  });
});

describe('tenant isolation — two clients in one fixture', () => {
  const twoClientCorpus = (): Corpus => ({
    clientId: 'client-A',
    clients: [
      { id: 'client-A', name: 'Alpha Consulting', plan: 'tier2' },
      { id: 'client-B', name: 'Beta Rivals', plan: 'tier3' },
    ],
    articles: [art({ ev: 'TEN-1', title: 'Shared public reporting' }, Date.now())],
    entities: [{ id: 'ent-anc', name: 'ANC' }],
    watchlist: [
      { client_id: 'client-A', entity_id: 'ent-anc', name: 'ANC' },
      { client_id: 'client-B', entity_id: 'ent-secret', name: 'BETA-PRIVATE-ENTITY' },
    ],
    memory: [
      { client_id: 'client-A', memory_key: 'focus', memory_value: 'Gauteng metros' },
      { client_id: 'client-B', memory_key: 'secret', memory_value: 'BETA-PRIVATE-MEMO' },
    ],
  });

  it("never admits the other client's watchlist or memory", async () => {
    const { client } = makeSupabase(twoClientCorpus());
    const ctx = await buildAgentContext('client-A', 'What is happening with the ANC?', client as never);

    expect(ctx.client.id).toBe('client-A');
    expect(ctx.client.name).toBe('Alpha Consulting');

    const blob = JSON.stringify(ctx);
    expect(blob).not.toContain('BETA-PRIVATE-ENTITY');
    expect(blob).not.toContain('BETA-PRIVATE-MEMO');
    expect(blob).not.toContain('Beta Rivals');

    expect(ctx.watchlist.map((w) => w.entity_name)).toEqual(['ANC']);
    expect(ctx.client_memory.map((m) => m.memory_value)).toEqual(['Gauteng metros']);
  });

  it("keeps the other client's data out of the assembled prompt", async () => {
    const { client } = makeSupabase(twoClientCorpus());
    const ctx = await buildAgentContext('client-A', 'What is happening with the ANC?', client as never);
    const prompt = buildSystemPrompt(ctx, [], 'query');
    expect(prompt).not.toContain('BETA-PRIVATE-ENTITY');
    expect(prompt).not.toContain('BETA-PRIVATE-MEMO');
    expect(prompt).not.toContain('Beta Rivals');
  });

  it('filters every tenant table by both column and value', async () => {
    const { client, log } = makeSupabase(twoClientCorpus());
    await buildAgentContext('client-A', 'routine', client as never);
    const tenantReads = log.filter((l) => /^(clients|client_watchlist|client_memory|alerts)\[/.test(l));
    expect(tenantReads.length).toBeGreaterThan(0);
    for (const read of tenantReads) {
      // Column AND value, not merely the presence of an eq() call.
      expect(read).toMatch(/eq:(id|client_id)=client-A/);
    }
  });
});

describe('temporal boundaries — SAST vs UTC', () => {
  it('stamps the UTC date at 00:30 SAST, naming the previous day', async () => {
    vi.useFakeTimers(); vi.setSystemTime(SAST_JUST_AFTER_MIDNIGHT);
    const { client } = makeSupabase({ articles: [art({ ev: 'T-1' }, SAST_JUST_AFTER_MIDNIGHT)] });
    const ctx = await buildAgentContext('client-1', 'what happened today?', client as never);

    const sastDate = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Africa/Johannesburg', year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(new Date(SAST_JUST_AFTER_MIDNIGHT));

    expect(sastDate).toBe('2026-09-05');
    // BASELINE DEBT: the stamp is UTC-derived, so it disagrees with the
    // operating timezone for the first two hours of every SAST day.
    expect(ctx.context_window_date).toBe('2026-09-04');
    expect(ctx.context_window_date).not.toBe(sastDate);
  });

  it('agrees with SAST at 23:30 SAST, where both dates coincide', async () => {
    vi.useFakeTimers(); vi.setSystemTime(SAST_JUST_BEFORE_MIDNIGHT);
    const { client } = makeSupabase({ articles: [art({ ev: 'T-2' }, SAST_JUST_BEFORE_MIDNIGHT)] });
    const ctx = await buildAgentContext('client-1', 'what happened today?', client as never);
    expect(ctx.context_window_date).toBe('2026-09-04');
  });

  it('counts a rolling 24 hours, not the SAST calendar day', async () => {
    const NOW = SAST_JUST_AFTER_MIDNIGHT;   // 00:30 SAST on the 5th
    vi.useFakeTimers(); vi.setSystemTime(NOW);
    // Published 21:00 SAST on the 4th: inside a rolling 24h, outside "today".
    const yesterdayEvening = art({ ev: 'T-Y', published_at: new Date(Date.parse('2026-09-04T19:00:00.000Z')).toISOString() }, NOW);
    // Published 00:10 SAST on the 5th: inside both.
    const todayEarly = art({ ev: 'T-T', published_at: new Date(Date.parse('2026-09-04T22:10:00.000Z')).toISOString() }, NOW);

    const { client } = makeSupabase({ articles: [yesterdayEvening, todayEarly] });
    const ctx = await buildAgentContext('client-1', 'what happened today?', client as never);

    // BASELINE DEBT: articles_last_24h is a rolling window and counts both,
    // although only one falls on the SAST calendar day the user means.
    expect(ctx.pipeline_stats.articles_last_24h).toBe(2);

    const sastDay = (iso: string) => new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Africa/Johannesburg', year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(new Date(iso));
    expect(sastDay(yesterdayEvening.published_at!)).toBe('2026-09-04');
    expect(sastDay(todayEarly.published_at!)).toBe('2026-09-05');
  });
});

describe('offline boundary', () => {
  it('records a network attempt even when application code swallows the error', async () => {
    // searchKnowledgeBaseHybrid is wrapped in try/catch by buildAgentContext,
    // so a throw alone would leave no trace. The counter is the real proof.
    const { client } = makeSupabase({ articles: [] });
    await buildAgentContext('client-1', 'routine question', client as never);
    expect(networkAttempts()).toEqual([]);
  });

  it('counts a swallowed fetch attempt rather than losing it', async () => {
    try { await (globalThis.fetch as unknown as () => Promise<unknown>)(); } catch { /* swallowed, as app code does */ }
    expect(networkAttempts()).toHaveLength(1);
    expect(networkAttempts()[0]).toMatch(/^fetch:/);
  });
});
