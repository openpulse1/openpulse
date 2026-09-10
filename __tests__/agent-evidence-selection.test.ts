import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { installNetworkTrap, makeSupabase, type SynthArticle, type Ev } from './agent-eval/harness';

// ---------------------------------------------------------------------------
// EVIDENCE SELECTION under budget pressure.
//
// Synthetic corpus, invented places and publishers. Nothing from the acceptance
// case is named here, so what is tested is the selection rule rather than the
// incident that exposed it.
//
// PIPELINE tests. They assert which passages and provenance reach the assembled
// request. No provider is called; none of this guarantees model behaviour.
// ---------------------------------------------------------------------------

vi.mock('@/lib/knowledge/search', async (io) => {
  const actual = await io<typeof import('@/lib/knowledge/search')>();
  return {
    ...actual,
    searchKnowledgeBaseHybrid: async () => ({
      results: [], sources: [],
      vectorAttempted: false, keywordFallbackUsed: false, sourceTitleFallbackUsed: false,
    }),
    searchPmgContent: async () => [],
  };
});
vi.mock('@/lib/knowledge/extract-keywords', () => ({ extractKeywords: async (q: string) => q }));

import {
  buildAgentContext, ARTICLE_EXCERPT_MAX_CHARS, RELEVANT_ARTICLE_EXCERPT_MAX_CHARS,
} from '@/lib/ai/agent-context';
import { buildSystemPrompt, FINAL_INPUT_TOKEN_BUDGET } from '@/lib/ai/agent-prompt';

const NOW = Date.parse('2026-05-20T09:00:00.000Z');
const ago = (h: number) => new Date(NOW - h * 3_600_000).toISOString();

const make = (o: {
  id: string; title: string; content: string; tags: string[]; hours: number; source?: string;
}): SynthArticle => ({
  id: o.id, ev: o.id as Ev, title: o.title, content: o.content, summary: null,
  source_name: o.source ?? 'Wire', platform: 'rss',
  published_at: ago(o.hours), created_at: ago(o.hours),
  url: `https://pub.example/${o.id}`,
  issue_categories: [], dominant_themes: [], entity_mentions: [],
  province_tags: o.tags,
} as SynthArticle);

const QUESTION = 'What municipal service issues are being reported in the Western Cape today?';

/** Reporting from the province, on the subject asked about. */
const localOnTopic = make({
  id: 'local-on-topic', hours: 6,
  title: 'Stellenbosch municipal water outage enters third day',
  content: 'The Stellenbosch municipal service teams say the water outage will continue. '
    + 'Residents describe a municipal failure to restore supply. '.repeat(8),
  tags: ['western_cape'],
});

/** A lexical match from somewhere else: the question's words all appear, but
 *  the lead is about another province entirely. */
const outOfAreaLexical = make({
  id: 'out-of-area', hours: 1,
  title: 'Pretoria mayor promises municipal service overhaul',
  content: 'The Pretoria municipal service backlog dominated a Gauteng council sitting. '
    + 'Officials said municipal service reporting in Gauteng would improve. '.repeat(8)
    + ' The mayor compared the position with Cape Town.',
  tags: ['gauteng', 'western_cape'],
});

/** Local, recent, and about nothing the question asked. Newer than the
 *  on-topic story, so a pure recency floor would prefer it. */
const localOffTopic = Array.from({ length: 6 }, (_, i) => make({
  id: `local-off-${i}`, hours: 2,
  title: `Cape Town gallery opens exhibition ${i}`,
  content: 'An exhibition opened in Cape Town this week to steady attendance. '.repeat(8),
  tags: ['western_cape'],
}));

async function assemble(articles: SynthArticle[], extraChars = 1_000) {
  const { client } = makeSupabase({ articles, entities: [] });
  const context = await buildAgentContext('client-1', QUESTION, client as never);
  const prompt = buildSystemPrompt(context, [], 'query', extraChars);
  const find = (id: string) => context.top_articles.find((a) => a.id === id);
  return { context, prompt, find };
}

beforeEach(() => {
  installNetworkTrap();
  vi.useFakeTimers(); vi.setSystemTime(NOW);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('local reporting survives a competing lexical match', () => {
  const corpus = [outOfAreaLexical, localOnTopic, ...localOffTopic];

  it('delivers the local passage, not merely the local id', async () => {
    const { prompt } = await assemble(corpus);
    // The decisive sentence has to arrive, not just a citation line.
    expect(prompt).toMatch(/Stellenbosch municipal service teams/);
  });

  it('does not give the out-of-area match local authority', async () => {
    const { find } = await assemble(corpus);
    expect(find('out-of-area')!.geo_focus).toBe('incidental');
    expect(find('out-of-area')!.evidence_tier).toBe('out_of_area');
    expect(find('local-on-topic')!.evidence_tier).toBe('local');
  });

  it('gives the wider excerpt ceiling to local reporting only', async () => {
    const { find } = await assemble(corpus);
    expect((find('local-on-topic')!.excerpt ?? '').length).toBeGreaterThan(ARTICLE_EXCERPT_MAX_CHARS);
    expect((find('local-on-topic')!.excerpt ?? '').length).toBeLessThanOrEqual(RELEVANT_ARTICLE_EXCERPT_MAX_CHARS);
    expect((find('out-of-area')!.excerpt ?? '').length).toBeLessThanOrEqual(ARTICLE_EXCERPT_MAX_CHARS);
  });

  it('ranks on-topic local reporting above newer off-topic local reporting', async () => {
    // The point of tiering rather than a recency floor: everything here is
    // local, and the off-topic stories are newer. Recency alone would surface
    // the gallery openings.
    const { context } = await assemble(corpus);
    const onTopic = context.top_articles.find((a) => a.id === 'local-on-topic')!;
    const offTopic = context.top_articles.filter((a) => a.id!.startsWith('local-off-'));
    expect(onTopic.evidence_tier).toBe('local');
    for (const a of offTopic) {
      expect(onTopic.relevance_score!).toBeGreaterThan(a.relevance_score!);
    }
  });
});

describe('excerpt allocation preserves the ranking that chose the evidence', () => {
  // Independently reproduced blocker. Shortest-first allocation inside the
  // primary group starved the highest-ranked local passage: four lower-ranked
  // excerpts at ~750 characters took the whole 3,000-character budget and the
  // top-ranked article kept its citation line with its excerpt removed. The
  // ranking picked the answering article and the allocator then overrode it on
  // length alone.
  const DECISIVE = 'DECISIVE_LOCAL_PASSAGE';
  const topRanked = make({
    id: 'top-ranked', hours: 5,
    title: 'Western Cape municipal service issues reported in Stellenbosch',
    content: `${DECISIVE} Stellenbosch municipal service issues reported across the Western Cape. `
      + 'Further detail on the municipal service repair programme. '.repeat(40),
    tags: ['western_cape'],
  });
  const lowerRanked = Array.from({ length: 4 }, (_, i) => make({
    id: `lower-${i}`, hours: 4,
    title: `Stellenbosch gallery notice ${i}`,
    content: ('A municipal notice about a gallery. ' + 'Routine detail. '.repeat(40)).slice(0, 750),
    tags: ['western_cape'],
  }));

  it('delivers the top-ranked passage, not only its citation line', async () => {
    const { context, prompt } = await assemble([...lowerRanked, topRanked]);
    const target = context.top_articles.find((a) => a.id === 'top-ranked')!;
    expect(target.evidence_tier).toBe('local');
    for (const other of context.top_articles.filter((a) => a.id !== 'top-ranked')) {
      expect(target.relevance_score!).toBeGreaterThan(other.relevance_score!);
    }
    expect(prompt).toContain(target.title);   // citation, necessary
    expect(prompt).toContain(DECISIVE);       // passage, the point
  });

  it('still keeps the combined excerpt budget', async () => {
    const { prompt } = await assemble([...lowerRanked, topRanked]);
    const budget = Number(/excerpt_char_budget=(\d+)/.exec(prompt)![1]);
    const rendered = [...prompt.matchAll(/^ {2}excerpt: "([\s\S]*?)"(?: \[truncated\])?$/gm)]
      .reduce((n, m) => n + m[1].length, 0);
    expect(rendered).toBeLessThanOrEqual(budget);
  });

  it('does not let one long excerpt take the whole budget', async () => {
    // Anti-starvation never rested on the comparator: the per-article ceiling
    // means the top-ranked article can take at most a third of the budget, so
    // others are still served.
    const { prompt } = await assemble([...lowerRanked, topRanked]);
    const rendered = (prompt.match(/^ {2}excerpt: "/gm) ?? []).length;
    expect(rendered).toBeGreaterThan(1);
  });
});

describe('a question with no geographic scope keeps its previous behaviour', () => {
  it('classifies nothing geographically and tiers on the question match alone', async () => {
    const { client } = makeSupabase({ articles: [localOnTopic, outOfAreaLexical], entities: [] });
    const context = await buildAgentContext(
      'client-1', 'What municipal service issues are being reported today?', client as never);
    for (const a of context.top_articles) {
      expect(a.geo_focus).toBe('none');
      expect(['relevant', 'recency']).toContain(a.evidence_tier);
    }
  });
});

describe('the budgets are unchanged by any of this', () => {
  const many = Array.from({ length: 14 }, (_, i) => make({
    id: `bulk-${i}`, hours: 4,
    title: `Cape Town municipal service report ${i}`,
    content: 'Municipal service reporting continues across the Western Cape district. '.repeat(30),
    tags: ['western_cape'],
  }));

  it('keeps rendered excerpts within the combined character budget', async () => {
    const { prompt } = await assemble(many, 1_000);
    const budget = Number(/excerpt_char_budget=(\d+)/.exec(prompt)![1]);
    const rendered = [...prompt.matchAll(/^ {2}excerpt: "([\s\S]*?)"(?: \[truncated\])?$/gm)]
      .reduce((n, m) => n + m[1].length, 0);
    expect(rendered).toBeLessThanOrEqual(budget);
  });

  it('holds the final input ceiling', async () => {
    const extraChars = 8_000;
    const { prompt } = await assemble(many, extraChars);
    const estimate = Math.ceil(prompt.length / 4) + Math.ceil(extraChars / 4);
    expect(estimate).toBeLessThanOrEqual(FINAL_INPUT_TOKEN_BUDGET);
  });

  it('does not promise every local article the wider ceiling', async () => {
    const { context } = await assemble(many, 1_000);
    const local = context.top_articles.filter((a) => a.evidence_tier === 'local');
    expect(local.length).toBeGreaterThan(3);
    // The per-article ceiling is a cap; the combined budget still governs, so
    // some of these render short or not at all.
    const { prompt } = await assemble(many, 1_000);
    const renderedExcerpts = (prompt.match(/^ {2}excerpt: "/gm) ?? []).length;
    expect(renderedExcerpts).toBeLessThan(local.length);
  });
});
