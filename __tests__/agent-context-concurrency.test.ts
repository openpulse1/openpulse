import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { installNetworkTrap, makeSupabase, type SynthArticle } from './agent-eval/harness';

// ---------------------------------------------------------------------------
// Supporting retrieval overlaps; dependencies still hold.
//
// Measured in production 2026-09-08 16:15 UTC: knowledge search 3,855ms and
// parliamentary search 7,883ms ran AFTER article retrieval (1,412ms) and
// historical lookup (6,052ms), though neither depends on them. Real delays are
// used here rather than fake timers, because the property under test is that
// two waits happen at the same time.
// ---------------------------------------------------------------------------

const KB_MS = 150;
const PMG_MS = 400;

const h = vi.hoisted(() => ({
  order: [] as string[],
  kbThrows: false,
  pmgThrows: false,
}));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

vi.mock('@/lib/knowledge/search', async (io) => {
  const actual = await io<typeof import('@/lib/knowledge/search')>();
  return {
    ...actual,
    searchKnowledgeBaseHybrid: async () => {
      h.order.push('kb:start');
      await sleep(KB_MS);
      if (h.kbThrows) { h.order.push('kb:throw'); throw new Error('kb down'); }
      h.order.push('kb:end');
      return {
        results: [{ source: 'Doc A', source_type: 'manifesto', section: null, content: 'KB EVIDENCE ALPHA' }],
        sources: ['Doc A'], vectorAttempted: true, keywordFallbackUsed: false, sourceTitleFallbackUsed: false,
      };
    },
    searchPmgContent: async () => {
      h.order.push('pmg:start');
      await sleep(PMG_MS);
      if (h.pmgThrows) { h.order.push('pmg:throw'); throw new Error('pmg down'); }
      h.order.push('pmg:end');
      return [{
        title: 'PMG EVIDENCE BETA', body: 'committee body', content_type: 'committee',
        committee_name: 'C', published_at: '2026-09-01', source_url: null,
        source_attribution: 'CC BY 3.0 ZA',
      }];
    },
  };
});
vi.mock('@/lib/knowledge/extract-keywords', () => ({
  extractKeywords: async (q: string) => { h.order.push('keywords'); return q; },
}));

import { buildAgentContext } from '@/lib/ai/agent-context';

const NOW = Date.parse('2026-09-08T12:00:00.000Z');
const QUESTION = 'Gauteng education department applications 2027 admissions figures';

function article(i: number): SynthArticle {
  const t = new Date(NOW - (i + 1) * 60_000).toISOString();
  return {
    ev: `EV-${i}`, id: `a-${i}`, title: `Article ${i}`, content: 'Body text.',
    source_name: 'Wire', platform: 'rss', published_at: t, created_at: t,
    url: `https://wire.example/a/EV-${i}`,
    issue_categories: [], dominant_themes: [], entity_mentions: [], province_tags: ['gauteng'],
  } as SynthArticle;
}
const corpus = { articles: Array.from({ length: 8 }, (_, i) => article(i)) };

let timings: Record<string, number> = {};
beforeEach(() => {
  installNetworkTrap();
  h.order = []; h.kbThrows = false; h.pmgThrows = false;
  timings = {};
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    if (String(args[0]).includes('context stage timings')) {
      timings = args[1] as Record<string, number>;
    }
  });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); });

async function build() {
  const { client } = makeSupabase(corpus);
  return buildAgentContext('client-1', QUESTION, client as never);
}

describe('independent supporting retrieval runs concurrently', () => {
  it('spends the longer leg, not the sum of both', async () => {
    await build();
    expect(timings.concurrent_knowledge_ms).toBeGreaterThanOrEqual(KB_MS - 20);
    expect(timings.concurrent_pmg_ms).toBeGreaterThanOrEqual(PMG_MS - 20);
    // The decisive property: the window they occupy is about the longer leg,
    // not both added together.
    expect(timings.supporting_span_ms)
      .toBeLessThan(timings.concurrent_knowledge_ms + timings.concurrent_pmg_ms);
    expect(timings.context_elapsed_ms)
      .toBeLessThan(timings.concurrent_knowledge_ms + timings.concurrent_pmg_ms + KB_MS);
  });

  it('starts both legs before either finishes', async () => {
    await build();
    const kbStart = h.order.indexOf('kb:start');
    const pmgStart = h.order.indexOf('pmg:start');
    const firstEnd = Math.min(
      ...['kb:end', 'pmg:end'].map((k) => h.order.indexOf(k)).filter((i) => i >= 0),
    );
    expect(kbStart).toBeGreaterThanOrEqual(0);
    expect(pmgStart).toBeGreaterThanOrEqual(0);
    expect(Math.max(kbStart, pmgStart)).toBeLessThan(firstEnd);
  });

  it('keeps the dependency: keywords are extracted before either leg starts', async () => {
    await build();
    const kw = h.order.indexOf('keywords');
    expect(kw).toBeGreaterThanOrEqual(0);
    expect(kw).toBeLessThan(h.order.indexOf('kb:start'));
    expect(kw).toBeLessThan(h.order.indexOf('pmg:start'));
  });
});

describe('failure isolation between supporting legs', () => {
  it('a failed parliamentary leg does not remove knowledge evidence', async () => {
    h.pmgThrows = true;
    const ctx = await build();
    expect(ctx.pmg_records ?? []).toHaveLength(0);
    expect(ctx.knowledge_chunks?.[0]?.chunk_text).toContain('KB EVIDENCE ALPHA');
    expect(ctx.top_articles.length).toBeGreaterThan(0);
  });

  it('a failed knowledge leg does not remove parliamentary evidence', async () => {
    h.kbThrows = true;
    const ctx = await build();
    expect(ctx.knowledge_chunks ?? []).toHaveLength(0);
    expect(ctx.pmg_records?.[0]?.document_name).toContain('PMG EVIDENCE BETA');
    expect(ctx.top_articles.length).toBeGreaterThan(0);
  });

  it('both legs failing still leaves article evidence intact', async () => {
    h.kbThrows = true; h.pmgThrows = true;
    const ctx = await build();
    expect(ctx.top_articles.length).toBeGreaterThan(0);
  });
});
