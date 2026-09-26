import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installNetworkTrap, makeSupabase, type SynthArticle } from './agent-eval/harness';
import type { AgentContext } from '@/types';

// ---------------------------------------------------------------------------
// Q1 acceptance failure, 2026-09-07 23:17 UTC — reproduction and fix.
//
// PULSE answered "Insufficient OpenPulse context to answer this question." for a
// question whose evidence was in the database and inside the retrieval window.
//
// Production runtime logs for that request:
//   province filter applied { provinces: ['gauteng'], province_article_count: 50 }
//   recent article count     { count: 50, window: 'last 48 hours' }
//   prompt budget            { current_articles_rendered: 3, articles_removed_for_budget: 6 }
//
// Measured against the production database at that timestamp: 179 Gauteng-tagged
// articles sat in the 48h window and the evidence article ranked 120th by
// published_at, so a LIMIT 50 recency fetch could never reach it.
//
// Everything below runs offline: the Supabase client, keyword extractor and
// knowledge search are the only stubs, installNetworkTrap fails the test on any
// egress, and nothing writes to a database.
// ---------------------------------------------------------------------------

const h = vi.hoisted(() => ({ captured: [] as Array<{ system: string; user: string }> }));

vi.mock('@/lib/knowledge/search', async (io) => {
  const actual = await io<typeof import('@/lib/knowledge/search')>();
  return {
    ...actual,
    searchKnowledgeBaseHybrid: async () => ({
      results: [], sources: [], vectorAttempted: false, keywordFallbackUsed: true, sourceTitleFallbackUsed: false,
    }),
    searchPmgContent: async () => [],
  };
});
// Identity extractor: the real one is a provider call. Using the question text
// verbatim is the WORST case for term selection, so passing here is meaningful.
vi.mock('@/lib/knowledge/extract-keywords', () => ({ extractKeywords: async (q: string) => q }));
vi.mock('@/lib/ai/deepseek', async (original) => ({
  ...await original<typeof import('@/lib/ai/deepseek')>(),
  callDeepSeek: async (system: string, user: string) => {
    h.captured.push({ system, user });
    return { text: 'stub', model: 'deepseek-test', tokensUsed: 1 };
  },
}));

import { buildAgentContext, buildRelevanceTerms } from '@/lib/ai/agent-context';
import { buildSystemPrompt } from '@/lib/ai/agent-prompt';
import { generatePulseAnswer } from '@/lib/ai/pulse-provider';

const NOW = Date.parse('2026-09-07T23:17:19.000Z');
const TARGET_EV = 'EV-TARGET';
const FIGURE = '805 688';
const QUESTION =
  'How many applications did the Gauteng Education Department receive for 2027 '
  + 'Grade 1 and Grade 8 places, how many parents did they come from, and how '
  + 'many individual pupils do they represent?';

function targetArticle(over: Partial<SynthArticle> = {}): SynthArticle {
  const t = '2026-09-07T02:39:20.000Z';
  return {
    ev: TARGET_EV,
    id: 'target-1',
    title: 'Gauteng schools face 2027 crunch: 405,000 spaces, but demand outstrips capacity',
    content:
      'The Gauteng Education Department received 805 688 applications from 357 468 parents '
      + 'and guardians for Grade 1 and Grade 8 places before the online admissions system '
      + 'closed at midnight on Friday, 4 September 2026. The applications represent 346 877 '
      + 'individual pupils because parents can apply to more than one school.',
    source_name: 'The Citizen',
    platform: 'rss',
    published_at: t,
    created_at: t,
    url: `https://www.citizen.co.za/a/${TARGET_EV}`,
    issue_categories: [], dominant_themes: [], entity_mentions: [],
    province_tags: ['gauteng'],
    ...over,
  };
}

/** `count` Gauteng articles published AFTER the target, so the target sinks
 *  below the recency limit exactly as it did in production. */
function newerGautengFiller(count: number): SynthArticle[] {
  const base = Date.parse('2026-09-07T03:00:00.000Z');
  return Array.from({ length: count }, (_, i) => {
    const t = new Date(base + (i + 1) * 60_000).toISOString();
    return {
      ev: `EV-FILL-${i}`,
      id: `fill-${i}`,
      title: `Gauteng municipal update ${i}`,
      content: 'Routine Gauteng municipal coverage with no admissions figures.',
      source_name: 'Filler Daily',
      platform: 'rss',
      published_at: t,
      created_at: t,
      url: `https://filler.example/a/EV-FILL-${i}`,
      issue_categories: [], dominant_themes: [], entity_mentions: [],
      province_tags: ['gauteng'],
    } as SynthArticle;
  });
}

async function contextFor(articles: SynthArticle[], question = QUESTION) {
  const { client } = makeSupabase({ articles });
  return buildAgentContext('client-1', question, client as never);
}

const hasTarget = (ctx: AgentContext) =>
  ctx.top_articles.some((a) => (a.url ?? '').includes(`/a/${TARGET_EV}`));

beforeEach(() => {
  installNetworkTrap();
  h.captured = [];
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
// The fake clock and the network trap are per-file state; they are put back
// so nothing this file installs outlives it.
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('question-aware retrieval reaches evidence recency cannot', () => {
  it('retrieves the answering article from behind sixty newer province articles', async () => {
    const ctx = await contextFor([targetArticle(), ...newerGautengFiller(60)]);
    expect(ctx.top_articles).toHaveLength(50);
    expect(hasTarget(ctx)).toBe(true);
    // Relevance-first ordering, so the budget protects it downstream.
    expect(ctx.top_articles[0]!.url).toContain(`/a/${TARGET_EV}`);
    expect(ctx.top_articles[0]!.question_relevant).toBe(true);
  });

  it('delivers the passage AND its provenance into the final provider request', async () => {
    const ctx = await contextFor([targetArticle(), ...newerGautengFiller(60)]);
    const system = buildSystemPrompt(ctx, [], 'query', 2_000);
    await generatePulseAnswer(system, 'user: question');

    expect(h.captured).toHaveLength(1);
    const sent = h.captured[0]!.system;
    // The figure exists only in the recovered body — not in the headline.
    expect(sent).toContain(FIGURE);
    // Provenance survives with it: source and citable URL.
    expect(sent).toContain('The Citizen');
    expect(sent).toContain(`/a/${TARGET_EV}`);
  });

  it('still answers from recency for a broad question with no distinctive terms', async () => {
    const articles = newerGautengFiller(60);
    const ctx = await contextFor(articles, 'What is the latest news?');
    expect(ctx.top_articles.length).toBeGreaterThan(0);
    // No relevance leg ran, so nothing is marked question-relevant.
    expect(ctx.top_articles.every((a) => !a.question_relevant)).toBe(true);
  });

  it('abstains rather than inventing when no article answers the question', async () => {
    const ctx = await contextFor(newerGautengFiller(20));
    expect(hasTarget(ctx)).toBe(false);
    const system = buildSystemPrompt(ctx, [], 'query', 2_000);
    // The abstention contract must survive the budgeting changes.
    expect(system).toContain('CURRENT ARTICLES');
    expect(system).not.toContain(FIGURE);
  });
});

describe('the relevance leg cannot widen eligibility', () => {
  it('does not surface a matching article outside the time window', async () => {
    const old = targetArticle({
      id: 'target-old',
      published_at: '2026-08-01T02:39:20.000Z',
      created_at: '2026-08-01T02:39:20.000Z',
    });
    const ctx = await contextFor([old, ...newerGautengFiller(60)]);
    expect(hasTarget(ctx)).toBe(false);
  });

  it('does not surface a matching article from another province', async () => {
    const wrongProvince = targetArticle({ id: 'target-wc', province_tags: ['western_cape'] });
    const ctx = await contextFor([wrongProvince, ...newerGautengFiller(60)]);
    expect(hasTarget(ctx)).toBe(false);
  });

  it('deduplicates an article found by both legs', async () => {
    // Recent enough to appear in the recency leg AND matching the question.
    const recentMatch = targetArticle({
      id: 'target-recent',
      published_at: '2026-09-07T22:00:00.000Z',
      created_at: '2026-09-07T22:00:00.000Z',
    });
    const ctx = await contextFor([recentMatch, ...newerGautengFiller(10)]);
    const occurrences = ctx.top_articles.filter((a) => (a.url ?? '').includes(`/a/${TARGET_EV}`));
    expect(occurrences).toHaveLength(1);
    expect(new Set(ctx.top_articles.map((a) => a.id)).size).toBe(ctx.top_articles.length);
  });
});

describe('untrusted question syntax', () => {
  it('reduces filter metacharacters to safe alphanumeric terms', () => {
    const hostile = 'gauteng*,content.ilike.*%*,or(id.eq.1)  "; drop table articles; --';
    for (const term of buildRelevanceTerms(hostile, hostile)) {
      expect(term).toMatch(/^[a-z0-9]+$/);
    }
  });

  it('runs a hostile question without error and without returning everything', async () => {
    const ctx = await contextFor(
      [targetArticle(), ...newerGautengFiller(60)],
      'gauteng*,content.ilike.*%*,or(id.eq.1) admissions applications',
    );
    expect(ctx.top_articles.length).toBeLessThanOrEqual(50);
  });

  it('yields too few terms to search when the question is only punctuation', () => {
    expect(buildRelevanceTerms('***', '?!.,()')).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Evidence budgeting. Built from an explicit context so the budget is tested
// directly rather than through retrieval.
// ---------------------------------------------------------------------------
function ctxWith(over: Partial<AgentContext>): AgentContext {
  return {
    client: { id: 'c1', name: 'Client', plan: 'free' },
    client_memory: [], pinned_article: null,
    query_time_window: '48h', query_time_window_start: null, latest_timestamp_used: null,
    watchlist: [], recent_alerts: [], top_articles: [],
    entity_registry_matches: [], entity_confidence_signals: [],
    relevant_historical_articles: [], recent_narratives: [], proxy_risk_candidates: [],
    older_context: [],
    pipeline_stats: { total_articles: 100, articles_last_24h: 50, active_feeds: 25 },
    article_context_label: 'last 48 hours',
    context_window_date: '2026-09-07', context_window_date_sast: '2026-09-07',
    user_query: QUESTION, is_document_grounded_query: false, manifesto_source_titles: [],
    has_knowledge_base_evidence: false, knowledge_chunks: [], pmg_records: [],
    ...over,
  } as AgentContext;
}

function articleItem(i: number, relevant: boolean) {
  return {
    id: `a-${i}`, title: `Article ${i}`, source: 'Src', source_type: 'article',
    platform: 'rss', published_at: '2026-09-07T10:00:00.000Z', created_at: '2026-09-07T10:00:00.000Z',
    category: null, url: `https://pub.example/a/A-${i}`, sentiment_score: 0,
    entity_names: [], entity_mentions: [],
    excerpt: relevant ? `Body containing ${FIGURE} applications.` : 'Routine body text.',
    excerpt_truncated: false,
    question_relevant: relevant,
  };
}

describe('evidence budgeting keeps the answering article', () => {
  it('drops unrelated knowledge and parliamentary bulk before article evidence', () => {
    const bulk = 'x'.repeat(1200);
    const ctx = ctxWith({
      top_articles: [
        ...Array.from({ length: 8 }, (_, i) => articleItem(i, false)),
        articleItem(99, true),
      ],
      knowledge_chunks: Array.from({ length: 10 }, (_, i) => ({
        document_name: `Manifesto ${i}`, chunk_text: bulk, source_type: 'manifesto',
      })),
      pmg_records: Array.from({ length: 6 }, (_, i) => ({
        document_name: `PMG ${i}`, chunk_text: bulk, content_type: 'committee',
        committee_name: 'C', published_at: '2026-09-01', source_url: null,
        source_attribution: 'CC BY 3.0 ZA',
      })),
      has_knowledge_base_evidence: true,
    });

    const system = buildSystemPrompt(ctx, [], 'query', 2_000);

    // The article that answers the question survives, with its figure.
    expect(system).toContain(FIGURE);
    expect(system).toContain('/a/A-99');
    // Supporting bulk was cut, and the prompt says so rather than hiding it.
    expect(system).toContain('supporting_removed_for_budget=');
    expect(system).not.toContain('supporting_removed_for_budget=0');
    expect(system).toContain('question_relevant_articles_rendered=1');
  });

  it('lets the conversation remainder, not just the base context, force a trim', () => {
    const build = (extra: number) => buildSystemPrompt(ctxWith({
      top_articles: [articleItem(99, true), ...Array.from({ length: 7 }, (_, i) => articleItem(i, false))],
    }), [], 'query', extra);

    // Identical base context; only the size of what the caller sends alongside
    // it differs. Budgeting the FINAL assembled input means that must matter.
    const removed = (p: string) => Number(/articles_removed_for_budget=(\d+)/.exec(p)?.[1] ?? -1);
    const rendered = (p: string) => Number(/question_relevant_articles_rendered=(\d+)/.exec(p)?.[1] ?? -1);

    const relaxed = build(0);
    const squeezed = build(400_000);
    expect(removed(squeezed)).toBeGreaterThan(removed(relaxed));
    // Whatever the squeeze, the article that answers the question survives:
    // with its citation when its passage fits, as its identifier when not.
    expect(rendered(squeezed)).toBe(1);
    expect(squeezed.includes('url: https://pub.example/a/A-99') || squeezed.includes('record_id: a-99')).toBe(true);
  });

  it('preserves document-first behaviour for a genuinely document-grounded question', () => {
    const ctx = ctxWith({
      is_document_grounded_query: true,
      has_knowledge_base_evidence: true,
      user_query: 'What does the DA manifesto say about policing?',
      knowledge_chunks: Array.from({ length: 10 }, (_, i) => ({
        document_name: `DA 2024 Election Manifesto ${i}`,
        chunk_text: `Policing commitment number ${i}. `.repeat(40),
        source_type: 'manifesto',
      })),
      top_articles: [articleItem(1, false)],
    });
    const system = buildSystemPrompt(ctx, [], 'query', 2_000);
    // Document evidence leads and is not capped away by the supporting trim.
    expect(system).toContain('DOCUMENT_EVIDENCE');
    expect(system).toContain('DA 2024 Election Manifesto 0');
    // The supporting-material cap must never touch a document-grounded answer:
    // that path returns before the trim ladder and reports no such trim.
    expect(system).not.toContain('supporting_removed_for_budget=');
  });

  it('gives the decisive excerpt its budget before seven unrelated excerpts', () => {
    // The independently reproduced starvation case. Shortest-first allocation
    // alone let 7 x 450 = 3,150 characters of unrelated excerpt consume a
    // 3,000-character budget, leaving the answering article's 574-character
    // excerpt omitted while its citation line stayed. That reads as evidence
    // but cannot support an answer, so citation survival is asserted as NOT
    // sufficient here.
    const decisive = 'DECISIVE_FIGURE_805688';
    const target = {
      ...articleItem(0, true),
      excerpt: `${'P'.repeat(550)} ${decisive} `,
    };
    const unrelated = Array.from({ length: 7 }, (_, i) => ({
      ...articleItem(i + 1, false),
      excerpt: 'R'.repeat(450),
    }));
    const system = buildSystemPrompt(ctxWith({ top_articles: [target, ...unrelated] }), [], 'query', 0);

    expect(system).toContain('/a/A-0');        // citation, necessary
    expect(system).toContain(decisive);        // passage, the point
  });

  it('reclaims excerpt budget from articles the trim removed', () => {
    // Budget held by removed articles must not keep survivors truncated.
    //
    // The remainder below is sized to force the ARTICLE trim without reaching
    // the hard final ceiling, where the last-resort pass sheds even protected
    // excerpts by design. The grounding instructions grew by roughly 330
    // estimated tokens, so this moved from 40,000 to 32,000 characters;
    // 36,000 and 28,000 also hold. The assertion is unchanged.
    const decisive = 'RECLAIMED_FIGURE_346877';
    const target = { ...articleItem(0, true), excerpt: `${'P'.repeat(900)} ${decisive} ` };
    const bulk = Array.from({ length: 7 }, (_, i) => ({
      ...articleItem(i + 1, false),
      excerpt: 'R'.repeat(1_200),
    }));
    const system = buildSystemPrompt(
      ctxWith({ top_articles: [target, ...bulk] }), [], 'query', 32_000,
    );
    expect(system).toContain(decisive);
  });

  it('keeps the untrusted-evidence boundary around retrieved context', () => {
    const ctx = ctxWith({ top_articles: [articleItem(1, true)] });
    const system = buildSystemPrompt(ctx, [], 'query', 0);
    expect(system).toMatch(/BEGIN_UNTRUSTED|UNTRUSTED/);
  });
});

// ---------------------------------------------------------------------------
// Saturation of the relevance leg itself.
//
// RELEVANCE_CANDIDATE_LIMIT caps rows RETURNED, not rows examined, and the rows
// returned are still chosen by published_at. So the new leg has its own version
// of the original failure: if more articles match a tier than the cap allows,
// recency decides again. The ladder runs most-selective-first specifically so a
// tighter conjunction is tried BEFORE a saturated looser one.
// ---------------------------------------------------------------------------

/** Newer articles that match the first three terms but nothing more specific. */
function partialMatchFiller(count: number): SynthArticle[] {
  const base = Date.parse('2026-09-07T03:00:00.000Z');
  return Array.from({ length: count }, (_, i) => {
    const t = new Date(base + (i + 1) * 60_000).toISOString();
    return {
      ev: `EV-PART-${i}`, id: `part-${i}`,
      title: `Gauteng education roundup ${i}`,
      content: 'Gauteng education applications continue across schools this term.',
      source_name: 'Filler Daily', platform: 'rss',
      published_at: t, created_at: t,
      url: `https://filler.example/a/EV-PART-${i}`,
      issue_categories: [], dominant_themes: [], entity_mentions: [],
      province_tags: ['gauteng'],
    } as SynthArticle;
  });
}

/** Newer articles matching EVERY term the question yields — indistinguishable
 *  from the answering article by term overlap alone. */
function fullMatchFiller(count: number): SynthArticle[] {
  const base = Date.parse('2026-09-07T03:00:00.000Z');
  return Array.from({ length: count }, (_, i) => {
    const t = new Date(base + (i + 1) * 60_000).toISOString();
    return {
      ev: `EV-FULL-${i}`, id: `full-${i}`,
      title: `Gauteng education department applications 2027 receive ${i}`,
      content: 'The Gauteng education department will receive 2027 applications for places.',
      source_name: 'Filler Daily', platform: 'rss',
      published_at: t, created_at: t,
      url: `https://filler.example/a/EV-FULL-${i}`,
      issue_categories: [], dominant_themes: [], entity_mentions: [],
      province_tags: ['gauteng'],
    } as SynthArticle;
  });
}

describe('relevance-leg saturation', () => {
  it('retrieves the target itself, marked relevant, past sixty partial matches', async () => {
    // Sixty exceeds BOTH caps, so neither leg can deliver it by recency: the
    // relevance leg must, and the article must be MARKED relevant so evidence
    // budgeting protects it downstream. Forty-five passed for the wrong reason.
    const ctx = await contextFor([targetArticle(), ...partialMatchFiller(60)]);
    const target = ctx.top_articles.find((a) => (a.url ?? '').includes(`/a/${TARGET_EV}`));
    expect(target, 'the answering article should survive the partial-match tier').toBeDefined();
    expect(target?.question_relevant).toBe(true);
  });

  it('tightens past a saturated tier when the answering article is more specific', async () => {
    // 45 newer partial matches would saturate the three-term tier. The
    // six-term tier runs first and matches only the answering article.
    const ctx = await contextFor([targetArticle(), ...partialMatchFiller(45)]);
    expect(hasTarget(ctx)).toBe(true);
    expect(ctx.top_articles[0]!.question_relevant).toBe(true);
  });

  it('DOCUMENTED LIMIT: cannot retrieve it when newer articles match every term', async () => {
    // Sixty, not forty-five: the count must exceed BOTH caps. Below the
    // recency cap of fifty the article arrives through the recency leg anyway,
    // which would have hidden this limit behind a passing test.
    //
    // Every tier, including the tightest, then matches more rows than the
    // relevance cap, and that cap is filled by published_at. No tier can
    // separate the answering article from the noise, because ranking would have
    // to happen in the database. This is the known boundary of the fix,
    // asserted rather than claimed — raising either cap only moves it.
    const ctx = await contextFor([targetArticle(), ...fullMatchFiller(60)]);
    expect(hasTarget(ctx)).toBe(false);
    // Recency evidence is still served; the request does not fail.
    expect(ctx.top_articles.length).toBeGreaterThan(0);
  });

  it('still serves recency evidence when the relevance leg finds nothing at all', async () => {
    const ctx = await contextFor(newerGautengFiller(12), 'housing subsidy backlog nationally');
    expect(ctx.top_articles.length).toBeGreaterThan(0);
    expect(ctx.top_articles.every((a) => !a.question_relevant)).toBe(true);
  });
});
