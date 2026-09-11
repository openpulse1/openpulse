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

/** Passages paired with the source line they were rendered under. Asserting on
 *  these is what distinguishes reportable evidence from a citation the model
 *  cannot read. */
function sourcedPassages(prompt: string): Array<{ title: string; source: string; url: string; passage: string }> {
  const lines = prompt.split('\n');
  const out: Array<{ title: string; source: string; url: string; passage: string }> = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i].startsWith('- title:')) continue;
    const m = /^ {2}excerpt: "([\s\S]*?)"(?: \[truncated\])?$/.exec(lines[i + 1] ?? '');
    if (!m) continue;
    out.push({
      title: (/^- title: "([^"]*)"/.exec(lines[i]) ?? [])[1] ?? '',
      source: (/source_name: ([^;]+)/.exec(lines[i]) ?? [])[1] ?? '',
      url: (/url: (\S+)/.exec(lines[i]) ?? [])[1] ?? '',
      passage: m[1],
    });
  }
  return out;
}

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

  it('sheds proportionately, and never below the reportable floor', async () => {
    const seen: Array<{ n: number; passages: number; sourced: number }> = [];
    for (const n of [2, 3, 4, 5, 6, 7, 8, 12]) {
      const { prompt, passages } = await assemble(n);
      // Every surviving passage must be the SOURCE TEXT, sitting on a line the
      // model can attribute. A count of rendered excerpts proves neither.
      const sourced = sourcedPassages(prompt).filter((x) => x.passage.includes(PASSAGE)).length;
      seen.push({ n, passages, sourced });
    }

    for (const row of seen) {
      expect(row.passages, `n=${row.n}: the section must not be emptied`)
        .toBeGreaterThanOrEqual(Math.min(3, row.n));
      expect(row.sourced, `n=${row.n}: every passage carries its source`).toBe(row.passages);
    }
  });

  it('holds the floor past the point where the fixed text fills the target', async () => {
    // The boundary this replaces was recorded as a limit to live with: at seven
    // articles the shed emptied the section and at eight the article trim
    // removed five at once. Neither was a property of the question — both were
    // the ladder chasing a target the fixed instruction text had already
    // consumed. Crossing the soft target is now answered by saying so.
    for (const n of [7, 8]) {
      const { prompt, passages } = await assemble(n);
      expect(passages, `n=${n}`).toBeGreaterThanOrEqual(3);
      expect(prompt, `n=${n}`).toContain(PASSAGE);

      // The articles stay too: an article carries its passage away with it, so
      // deleting one to buy a target already conceded costs more than it saves.
      expect(prompt, `n=${n}`).toMatch(/articles_removed_for_budget=0/);

      // The overrun is stated, not hidden, and it is nowhere near the ceiling.
      expect(prompt, `n=${n}`).toMatch(/over its 5000-token target/);
      expect(Math.ceil(prompt.length / 4) + 500).toBeLessThan(FINAL_INPUT_TOKEN_BUDGET);

      // Whatever was shed is still accounted for by name.
      expect(prompt, `n=${n}`).toMatch(/RETRIEVED WITHOUT PASSAGE \(\d+ current, \d+ historical; identifiers only, not reportable\)/);
      expect(prompt, `n=${n}`).toMatch(/excerpts_omitted_for_budget=[1-9]/);
    }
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
