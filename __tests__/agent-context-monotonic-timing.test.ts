import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installNetworkTrap, makeSupabase, type SynthArticle } from './agent-eval/harness';

// ---------------------------------------------------------------------------
// STAGE TIMINGS ARE DURATIONS, SO THEY COME FROM A MONOTONIC CLOCK.
//
// A full offline run failed "spends the longer leg" with a knowledge leg of
// -2,041 ms. Every stage timing was a difference of two Date.now() readings,
// and the wall clock on this host is stepped by the hypervisor's time
// synchronisation, so a step backwards between two readings produced a
// negative duration and a diagnostic that could not be true. This test steps
// the wall clock backwards INSIDE a supporting leg and requires every
// reported duration to stay non-negative and the span to stay coherent.
// ---------------------------------------------------------------------------

const h = vi.hoisted(() => ({ stepBackMs: 0 }));

vi.mock('@/lib/knowledge/search', async (io) => {
  const actual = await io<typeof import('@/lib/knowledge/search')>();
  return {
    ...actual,
    searchKnowledgeBaseHybrid: async () => {
      // The wall clock jumps backwards while this leg is in flight.
      if (h.stepBackMs > 0) vi.setSystemTime(Date.now() - h.stepBackMs);
      return { results: [{ source: 'Doc A', source_type: 'manifesto', section: null, content: 'KB EVIDENCE' }], sources: ['Doc A'], vectorAttempted: true, keywordFallbackUsed: false, sourceTitleFallbackUsed: false };
    },
    searchPmgContent: async () => [],
  };
});
vi.mock('@/lib/knowledge/extract-keywords', () => ({ extractKeywords: async (q: string) => q }));

import { buildAgentContext } from '@/lib/ai/agent-context';

const NOW = Date.parse('2026-09-08T12:00:00.000Z');
const article = (i: number): SynthArticle => ({
  ev: `EV-${i}`, id: `a-${i}`, title: `Article ${i}`, content: 'Body text.', source_name: 'Wire', platform: 'rss',
  published_at: new Date(NOW - (i + 1) * 60_000).toISOString(), created_at: new Date(NOW - (i + 1) * 60_000).toISOString(),
  url: `https://wire.example/a/EV-${i}`, issue_categories: [], dominant_themes: [], entity_mentions: [], province_tags: ['gauteng'],
} as SynthArticle);

let timings: Record<string, number> = {};
beforeEach(() => {
  installNetworkTrap();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  timings = {};
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    if (String(args[0]).includes('context stage timings')) timings = args[1] as Record<string, number>;
  });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); h.stepBackMs = 0; });

describe('stage timings under a wall-clock step', () => {
  it('reports no negative duration when the clock steps back by two seconds mid-leg', async () => {
    h.stepBackMs = 2_041;
    const { client } = makeSupabase({ articles: Array.from({ length: 4 }, (_, i) => article(i)) });
    await buildAgentContext('client-1', 'Gauteng education department applications', client as never);
    expect(Object.keys(timings)).toContain('concurrent_knowledge_ms');
    for (const [name, value] of Object.entries(timings)) {
      expect(value, name).toBeGreaterThanOrEqual(0);
    }
    // The span that holds both legs cannot be shorter than either leg.
    expect(timings.supporting_span_ms).toBeGreaterThanOrEqual(timings.concurrent_knowledge_ms!);
    expect(timings.supporting_span_ms).toBeGreaterThanOrEqual(timings.concurrent_pmg_ms!);
  });
});
