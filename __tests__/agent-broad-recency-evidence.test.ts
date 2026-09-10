import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { installNetworkTrap, makeSupabase, type SynthArticle, type Ev } from './agent-eval/harness';

// ---------------------------------------------------------------------------
// BROAD RECENCY QUESTIONS MUST STILL CARRY PASSAGES.
//
// "Give me the latest developments" matches nothing lexically and names no
// place, so no article is primary evidence. The wholesale excerpt trim treated
// that as licence to empty the evidence section: five articles crossed the soft
// target by sixteen estimated tokens and lost every passage between them,
// leaving citation lines that name sources and say nothing. A citation the
// model cannot read is not evidence.
//
// Shedding is incremental now — least valuable first, stopping the moment the
// request fits — so the response is proportionate to the overrun.
//
// PIPELINE tests: they fix what the assembled request contains and where it
// came from. They are not a guarantee that a model uses it.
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
vi.mock('@/lib/knowledge/extract-keywords', () => ({ extractKeywords: async () => '' }));

import { buildAgentContext } from '@/lib/ai/agent-context';
import { buildSystemPrompt, FINAL_INPUT_TOKEN_BUDGET } from '@/lib/ai/agent-prompt';

const NOW = Date.parse('2026-05-20T09:00:00.000Z');
const ago = (h2: number) => new Date(NOW - h2 * 3_600_000).toISOString();
const PASSAGE = 'Workers restored water supply following repairs';

const article = (i: number): SynthArticle => ({
  id: `r${i}`, ev: `r${i}` as Ev,
  title: `Municipal update ${i}`,
  content: `${PASSAGE} at site ${i}. `.repeat(8),
  summary: null, source_name: 'Wire', platform: 'rss',
  published_at: ago(i + 1), created_at: ago(i + 1),
  url: `https://pub.example/r${i}`,
  issue_categories: [], dominant_themes: [], entity_mentions: [], province_tags: [],
} as SynthArticle);

/** Supporting context the request did not ask for. It is trimmed before article
 *  evidence is touched, so its presence must not cost passages. */
const withSupportingPressure = (n: number) => {
  h.chunks = Array.from({ length: n }, (_, i) => ({
    ev: `KB-${i}`, source: 'A 2024 Election Manifesto',
    content: 'background policy text that the question did not ask for '.repeat(12),
  }));
};

async function assemble(count: number, extraChars = 2_000) {
  const { client } = makeSupabase({ articles: Array.from({ length: count }, (_, i) => article(i)) });
  const context = await buildAgentContext('client-1', 'Give me the latest developments', client as never);
  const prompt = buildSystemPrompt(context, [], 'query', extraChars);
  return { context, prompt, passages: (prompt.match(/excerpt: "/g) ?? []).length };
}

beforeEach(() => {
  installNetworkTrap();
  h.chunks = [];
  vi.useFakeTimers(); vi.setSystemTime(NOW);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('a broad recency question keeps source passages', () => {
  it('delivers passages when nothing matches lexically', async () => {
    const { context, prompt, passages } = await assemble(5);

    // The premise: nothing is question-matched, so nothing is primary evidence.
    expect(context.top_articles).toHaveLength(5);
    expect(context.top_articles.every((a) => !a.question_relevant)).toBe(true);

    expect(passages, 'at least one passage must survive').toBeGreaterThan(0);
    expect(prompt, 'and it must be the source text, not only a citation')
      .toContain(PASSAGE);
  });

  it('names the source beside the passage it kept', async () => {
    const { prompt } = await assemble(5);
    const lines = prompt.split('\n');
    const i = lines.findIndex((l) => l.includes(`excerpt: "${PASSAGE}`));
    expect(i, 'a rendered passage').toBeGreaterThan(-1);
    // Provenance sits on the line above it.
    expect(lines[i - 1]).toMatch(/^- title: "Municipal update \d"; source_name: Wire/);
    expect(lines[i - 1]).toContain('url: https://pub.example/');
  });

  it('sheds proportionately rather than emptying the section', async () => {
    const relaxed = await assemble(2);
    const squeezed = await assemble(8);
    // More articles means more shedding, never all-or-nothing.
    expect(relaxed.passages).toBeGreaterThan(0);
    expect(squeezed.passages).toBeGreaterThan(0);
    expect(squeezed.prompt).toContain(PASSAGE);
  });

  it('keeps passages under realistic supporting-context pressure', async () => {
    withSupportingPressure(10);
    const { prompt, passages } = await assemble(5);
    // Supporting material is shed first and must not cost article passages.
    expect(prompt).toMatch(/supporting_removed_for_budget=[1-9]/);
    expect(passages).toBeGreaterThan(0);
    expect(prompt).toContain(PASSAGE);
  });

  it('still enforces the final input ceiling', async () => {
    withSupportingPressure(10);
    const extraChars = 8_000;
    const { prompt } = await assemble(8, extraChars);
    const estimate = Math.ceil(prompt.length / 4) + Math.ceil(extraChars / 4);
    expect(estimate).toBeLessThanOrEqual(FINAL_INPUT_TOKEN_BUDGET);
  });

  it('never renders more excerpt text than the combined budget allows', async () => {
    const { prompt } = await assemble(8);
    const budget = Number(/excerpt_char_budget=(\d+)/.exec(prompt)![1]);
    const rendered = [...prompt.matchAll(/^ {2}excerpt: "([\s\S]*?)"(?: \[truncated\])?$/gm)]
      .reduce((n, m) => n + m[1].length, 0);
    expect(rendered).toBeLessThanOrEqual(budget);
  });
});
