import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { installNetworkTrap, makeSupabase, type SynthArticle, type Ev } from './agent-eval/harness';

// ---------------------------------------------------------------------------
// WHAT SURVIVES THE BUDGET, AND WHAT IT IS ATTACHED TO.
//
// The soft target and the hard ceiling are different promises. 5,000 estimated
// tokens is a target the request AIMS at and may miss out loud; 14,000 is the
// ceiling the provider is actually held to. Conflating them emptied the
// evidence section: the fixed instruction text alone estimates near 4,600
// tokens, so nearly every request carrying evidence starts over the target, and
// a ladder that keeps trimming towards an unreachable number keeps trimming
// until nothing quotable is left. One fixture arrived naming eight sources with
// no text from any of them, at an estimated 5,149 tokens against a ceiling of
// 14,000.
//
// These tests assert the PASSAGES and the source lines they hang from. A count
// of rendered excerpts is not evidence that anything reportable arrived — that
// counter read eight while the section held identifiers.
//
// PIPELINE tests: they fix what the assembled request contains. They are not a
// guarantee that a model uses it.
// ---------------------------------------------------------------------------

const h = vi.hoisted(() => ({ chunks: [] as Array<{ source: string; content: string }> }));

vi.mock('@/lib/knowledge/search', async (io) => {
  const actual = await io<typeof import('@/lib/knowledge/search')>();
  return {
    ...actual,
    searchKnowledgeBaseHybrid: async (_q: string, limit: number) => ({
      results: h.chunks.slice(0, limit).map((c) => ({
        content: c.content, source: c.source, source_type: 'manifesto', section: undefined,
      })),
      sources: [...new Set(h.chunks.map((c) => c.source))],
      vectorAttempted: false, keywordFallbackUsed: true, sourceTitleFallbackUsed: false,
    }),
    searchPmgContent: async () => [],
  };
});
vi.mock('@/lib/knowledge/extract-keywords', () => ({ extractKeywords: async (q: string) => q }));

import { buildAgentContext } from '@/lib/ai/agent-context';
import { buildSystemPrompt, FINAL_INPUT_TOKEN_BUDGET } from '@/lib/ai/agent-prompt';

const NOW = Date.parse('2026-09-06T10:00:00.000Z');
const ago = (hours: number) => new Date(NOW - hours * 3_600_000).toISOString();

/** Passages paired with the line that says where each came from. */
function sourced(prompt: string): Array<{ title: string; source: string; date: string; url: string; passage: string }> {
  const lines = prompt.split('\n');
  const out: Array<{ title: string; source: string; date: string; url: string; passage: string }> = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i].startsWith('- title:')) continue;
    const m = /^ {2}excerpt: "([\s\S]*?)"(?: \[truncated\])?$/.exec(lines[i + 1] ?? '');
    if (!m) continue;
    const field = (k: string) => (new RegExp(`${k}: ([^;]+)`).exec(lines[i]) ?? [])[1] ?? '';
    out.push({
      title: (/^- title: "([^"]*)"/.exec(lines[i]) ?? [])[1] ?? '',
      source: field('source_name'), date: field('date'),
      url: (/url: (\S+)/.exec(lines[i]) ?? [])[1] ?? '',
      passage: m[1],
    });
  }
  return out;
}

const estimate = (prompt: string, extraChars = 0) =>
  Math.ceil(prompt.length / 4) + Math.ceil(extraChars / 4);

beforeEach(() => {
  installNetworkTrap();
  h.chunks = [];
  vi.useFakeTimers(); vi.setSystemTime(NOW);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

// ---------------------------------------------------------------------------

describe('ranked local evidence keeps its passage under budget pressure', () => {
  const localCorpus = () => Array.from({ length: 6 }, (_, i) => ({
    id: `wc-${i}`, ev: `WC-${i}` as Ev,
    title: i === 0 ? 'Cape Town municipal water repairs' : `Cape Town municipal report ${i}`,
    content: i === 0
      ? `DECISIVE_LOCAL_PASSAGE Cape Town municipal water repairs. ${'Additional detail. '.repeat(40)}`
      : `Cape Town municipal report ${i}. ${'Other reporting detail. '.repeat(40)}`,
    summary: null, source_name: i === 0 ? 'Daily Maverick' : 'Wire', platform: 'rss',
    published_at: ago(i + 1), created_at: ago(i + 1),
    url: `https://pub.example/wc/${i}`,
    issue_categories: [], dominant_themes: [], entity_mentions: [], province_tags: ['western_cape'],
  } as SynthArticle));

  it('serves the highest-ranked local article first and keeps it when the shed floors', async () => {
    // Ten large chunks of background push the request well past the target, so
    // the supporting trim, the excerpt shed and the article search all run.
    h.chunks = Array.from({ length: 10 }, () => ({ source: 'Provincial Plan', content: 'x'.repeat(2400) }));
    const { client } = makeSupabase({ articles: localCorpus() });
    const context = await buildAgentContext('client-1', 'Western Cape municipal water today', client as never);
    const prompt = buildSystemPrompt(context, [], 'query', 2_000);

    const target = context.top_articles.find((a) => a.id === 'wc-0')!;
    expect(target.evidence_tier).toBe('local');
    for (const other of context.top_articles.filter((a) => a.id !== 'wc-0')) {
      expect(target.relevance_score!).toBeGreaterThan(other.relevance_score!);
    }

    // Ranking decided which article answers the question, so it is the one that
    // must still be quotable after the trims — not merely still listed.
    const kept = sourced(prompt);
    expect(kept.length).toBeGreaterThanOrEqual(3);
    const decisive = kept.find((x) => x.url.endsWith('/wc/0'));
    expect(decisive, 'the top-ranked local article must keep its passage').toBeDefined();
    expect(decisive!.passage).toContain('DECISIVE_LOCAL_PASSAGE');
    expect(decisive!.source).toBe('Daily Maverick');
    expect(decisive!.date).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    // Background paid before evidence did, and nothing was silently dropped.
    expect(prompt).toMatch(/supporting_removed_for_budget=[1-9]/);
    expect(prompt).toMatch(/articles_removed_for_budget=0/);
  });
});

describe('document-grounded requests are not trimmed by the article ladder', () => {
  it('keeps the document passages the question is about', async () => {
    h.chunks = Array.from({ length: 6 }, (_, i) => ({
      source: 'ANC 2024 Election Manifesto',
      content: `MANIFESTO_CLAUSE_${i} The party commits to a measurable programme. ${'Supporting policy detail. '.repeat(30)}`,
    }));
    const { client } = makeSupabase({ articles: [] });
    const context = await buildAgentContext(
      'client-1', 'What does the ANC 2024 election manifesto say about local government?', client as never);
    expect(context.is_document_grounded_query).toBe(true);

    const prompt = buildSystemPrompt(context, [], 'query', 2_000);

    // The document path returns before the article trims, so the clauses the
    // question is about must survive as TEXT, attributed to the document.
    expect(prompt).toContain('MANIFESTO_CLAUSE_0');
    expect(prompt).toContain('ANC 2024 Election Manifesto');
    expect(prompt).toMatch(/KNOWLEDGE BASE EVIDENCE:/);
    expect(prompt).toMatch(/Answer only from KNOWLEDGE BASE EVIDENCE/);
    // The live-news framing is explicitly ruled out for this path.
    expect(prompt).toMatch(/Do not use live-news coverage language, 24-hour\/48-hour limitations, or "coverage is thin"/);

    // It is still bounded: the ceiling applies to every path.
    expect(estimate(prompt, 2_000)).toBeLessThanOrEqual(FINAL_INPUT_TOKEN_BUDGET);
  });

  it('does not shed supporting material as background when it IS the evidence', async () => {
    h.chunks = Array.from({ length: 6 }, (_, i) => ({
      source: 'ANC 2024 Election Manifesto', content: `MANIFESTO_CLAUSE_${i} ${'y'.repeat(600)}`,
    }));
    const { client } = makeSupabase({ articles: [] });
    const context = await buildAgentContext(
      'client-1', 'What does the ANC 2024 election manifesto say about water?', client as never);
    const prompt = buildSystemPrompt(context, [], 'query', 2_000);
    // The supporting-material trim explicitly exempts this path; if it ever
    // stops doing so, the document question loses the document.
    expect(prompt).toContain('MANIFESTO_CLAUSE_0');
    expect(prompt).not.toMatch(/supporting_removed_for_budget=[1-9]/);
  });
});

describe('the hard ceiling outranks the reportable floor', () => {
  const corpus = (n: number) => Array.from({ length: n }, (_, i) => ({
    id: `c-${i}`, ev: `C-${i}` as Ev, title: `Coalition report ${i}`,
    content: `CEILING_PASSAGE_${i} Reporting body text. ${'More detail. '.repeat(60)}`,
    summary: null, source_name: 'Wire', platform: 'rss',
    published_at: ago(i + 1), created_at: ago(i + 1),
    url: `https://pub.example/c/${i}`,
    issue_categories: [], dominant_themes: [], entity_mentions: [], province_tags: [],
  } as SynthArticle));

  const build = async (extraChars: number) => {
    h.chunks = Array.from({ length: 10 }, () => ({ source: 'Plan', content: 'x'.repeat(2400) }));
    const { client } = makeSupabase({ articles: corpus(8) });
    const context = await buildAgentContext('client-1', 'Summarise coalition reporting', client as never);
    return buildSystemPrompt(context, [], 'query', extraChars);
  };

  it('holds the floor while the ceiling still has room', async () => {
    // ~6,500 tokens of conversation plus six retained chunks. The soft target is exceeded
    // and reported. The ceiling is not in question, so nothing is paid for
    // the target that has already been conceded.
    const extraChars = 26_000;
    const prompt = await build(extraChars);
    expect(estimate(prompt, extraChars)).toBeLessThanOrEqual(FINAL_INPUT_TOKEN_BUDGET);
    expect(sourced(prompt).length).toBeGreaterThanOrEqual(3);
    expect(prompt).toMatch(/articles_removed_for_budget=0/);
    expect(prompt).toMatch(/over its 5000-token target/);
  });

  it('counts retained question evidence against the original 8,500-token conversation', async () => {
    const extraChars = 34_000;
    const prompt = await build(extraChars);
    expect(estimate(prompt, extraChars)).toBeLessThanOrEqual(FINAL_INPUT_TOKEN_BUDGET);
    expect(prompt).toMatch(/knowledge_chunk_count=[1-5];/);
    expect(sourced(prompt)).toHaveLength(0);
    expect(prompt).toContain('Article excerpts were removed');
  });

  it('yields the floor when the ceiling demands it, and says what went', async () => {
    // ~9,000 tokens of conversation: the request cannot fit AND keep three
    // passages. The ceiling is a promise about what is sent, so it wins — this
    // is the one budget allowed to cost the answering passage.
    const extraChars = 36_000;
    const prompt = await build(extraChars);
    expect(estimate(prompt, extraChars)).toBeLessThanOrEqual(FINAL_INPUT_TOKEN_BUDGET);
    expect(sourced(prompt).length).toBeLessThan(3);

    // What is gone is stated rather than implied, and the identifiers remain.
    expect(prompt).toMatch(/RETRIEVED WITHOUT PASSAGE \(\d+ current, \d+ historical; identifiers only, not reportable\)/);
    expect(prompt).toMatch(/BUDGET NOTE:/);
    expect(prompt).toMatch(/removed from CURRENT ARTICLES entirely/);
  });

  it('sheds everything it can and leaves the rest to the route when the ceiling is unreachable', async () => {
    // ~13,000 tokens of conversation. The fixed instruction text alone is near
    // 4,600 estimated tokens, so NO amount of trimming fits this under 14,000.
    // The builder must not pretend otherwise: it empties what it can and the
    // route refuses the request with 413 before any provider is called. That
    // backstop is covered in agent-chat-ceiling-refusal.test.ts; what is
    // asserted here is that the builder does not quietly return an oversized
    // request while still holding evidence it could have shed.
    const extraChars = 52_000;
    const prompt = await build(extraChars);
    expect(estimate(prompt, extraChars)).toBeGreaterThan(FINAL_INPUT_TOKEN_BUDGET);
    expect(sourced(prompt)).toHaveLength(0);
    expect(prompt).toMatch(/RETRIEVED WITHOUT PASSAGE \(\d+ current, \d+ historical; identifiers only, not reportable\)/);
    expect(prompt).toMatch(/BUDGET NOTE:/);
  });

  it('reports the final state, not the state of an abandoned trim', async () => {
    h.chunks = Array.from({ length: 10 }, () => ({ source: 'Plan', content: 'x'.repeat(2400) }));
    const { client } = makeSupabase({ articles: corpus(8) });
    const context = await buildAgentContext('client-1', 'Summarise coalition reporting', client as never);
    const prompt = buildSystemPrompt(context, [], 'query', 2_000);

    // Every counter must describe the request as returned. The article search
    // measures candidates it does not keep, and a diagnostics line describing a
    // discarded attempt would be worse than no line at all.
    const dl = /DATA LIMITATIONS:\n([^\n]+)/.exec(prompt)![1];
    const read = (k: string) => Number(new RegExp(`${k}=(\\d+)`).exec(dl)![1]);

    const currentLines = (prompt.match(/^- title:/gm) ?? []).length;
    expect(read('current_articles_rendered') + read('historical_articles_rendered')).toBe(currentLines);
    expect(read('excerpts_rendered')).toBe(sourced(prompt).length);
    expect(read('excerpts_omitted_for_budget'))
      .toBe((prompt.match(/^ {2}excerpt: omitted for budget \(stored text exists\)$/gm) ?? []).length);

    // A budget note claiming excerpts were removed must be able to point at one.
    if (/Article excerpts were removed from the evidence above/.test(prompt)) {
      expect(read('excerpts_omitted_for_budget')).toBeGreaterThan(0);
    }
    if (/removed from CURRENT ARTICLES entirely/.test(prompt)) {
      expect(read('articles_removed_for_budget')).toBeGreaterThan(0);
    }
  });

  it('terminates on a corpus with no protected evidence to fall back on', async () => {
    h.chunks = Array.from({ length: 10 }, () => ({ source: 'Plan', content: 'x'.repeat(2400) }));
    const { client } = makeSupabase({ articles: corpus(12) });
    const context = await buildAgentContext('client-1', 'Give me the latest developments', client as never);
    // The search removes at least one article per pass and stops at its floor;
    // reaching this assertion at all is the termination property.
    const prompt = buildSystemPrompt(context, [], 'query', 2_000);
    expect(prompt.length).toBeGreaterThan(0);
    expect(estimate(prompt, 2_000)).toBeLessThanOrEqual(FINAL_INPUT_TOKEN_BUDGET);
    expect(sourced(prompt).length).toBeGreaterThanOrEqual(3);
  });
});
