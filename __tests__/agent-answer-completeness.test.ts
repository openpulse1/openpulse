import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { installNetworkTrap, makeSupabase, type SynthArticle, type Ev } from './agent-eval/harness';
import articles from './fixtures/q1-articles.json';

// ---------------------------------------------------------------------------
// Q1 acceptance failures, 2026-09-08 and 2026-09-09 — EVIDENCE DELIVERY.
//
// SCOPE OF PROOF, and its limits.
//
// These tests drive the REAL path: buildAgentContext against a mocked database,
// then buildSystemPrompt on the context it returns. Every truncation production
// applies is applied here, because it is the same code.
//
// They do NOT capture either historical provider request. Neither string was
// recorded. The inputs here are re-created from the stored rows, so what these
// prove is what the current code delivers from those rows — not what was sent
// on the day. The 2026-09-09 request is separately evidenced by its own runtime
// log, which is where the diagnosis came from; this file is not that evidence.
//
// They also cannot establish what a model would answer. No provider is called.
// A stubbed answer would prove nothing about real-model behaviour, so none is
// stubbed. Whether the model uses delivered evidence correctly is a live test.
//
// The earlier version of this file asserted the figures survived assembly while
// handing the builder `excerpt: <whole 4,245-character body>`. Production never
// assembles that. It cut every excerpt at 400 characters, so the test passed on
// a prompt that could not exist and the real gap stayed invisible.
// ---------------------------------------------------------------------------

const h = vi.hoisted(() => ({ keywords: '' }));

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
vi.mock('@/lib/knowledge/extract-keywords', () => ({
  extractKeywords: async (q: string) => (h.keywords || q),
}));

import {
  buildAgentContext,
  buildArticleExcerpt,
  ARTICLE_EXCERPT_MAX_CHARS,
  RELEVANT_ARTICLE_EXCERPT_MAX_CHARS,
} from '@/lib/ai/agent-context';
import { buildSystemPrompt, FINAL_INPUT_TOKEN_BUDGET } from '@/lib/ai/agent-prompt';

type Row = { id: string; title: string; source: string; published_at: string; url: string; content: string };
const rows = articles as Row[];
const find = (s: string) => rows.find((r) => r.source === s)!;

// Sources differ in separator: The Citizen writes "805 688", eNCA "805,688".
// A figure is present if EITHER form appears; asserting one form only was my
// own error and hid that eNCA carries all three.
const has = (text: string, digits: string) =>
  text.includes(digits.replace(/^(\d{3})(\d{3})$/, '$1 $2'))
  || text.includes(digits.replace(/^(\d{3})(\d{3})$/, '$1,$2'));
const APPLICATIONS = '805688';
const PARENTS = '357468';
const LEARNERS = '346877';
const SPACES = '405627';

// The frozen acceptance question. Its own terms are what drive the relevance
// leg, so the question is not decoration here — it decides which articles are
// question-matched and therefore which excerpt ceiling they are cut at.
const Q1 = 'How many applications did the Gauteng Education Department receive for 2027 '
  + 'Grade 1 and Grade 8 places, how many parents did they come from, and how many '
  + 'individual pupils do they represent?';

// A question about something else entirely. The same articles are still served
// by the recency leg, but none of them match it, so none is question-relevant.
const UNRELATED = 'What did the water utility say about reservoir maintenance schedules?';

const NOW = Date.parse('2026-09-08T22:52:00.000Z');

function toSynth(r: Row): SynthArticle {
  return {
    ev: r.source as Ev,
    id: r.id,
    title: r.title,
    content: r.content,
    summary: null,
    source_name: r.source,
    platform: 'rss',
    published_at: r.published_at,
    created_at: r.published_at,
    url: r.url,
    issue_categories: [], dominant_themes: [],
    entity_mentions: [],
    // The question names Gauteng, so the province filter applies to this
    // request exactly as it did in production. Untagged rows would be excluded
    // before relevance was ever considered, and the fixture would prove nothing.
    province_tags: ['gauteng'],
  };
}

async function contextFor(question: string, corpusRows: SynthArticle[] = rows.map(toSynth)) {
  const { client } = makeSupabase({ articles: corpusRows, entities: [] });
  return buildAgentContext('client-1', question, client as never);
}

let logged: unknown[][] = [];

beforeEach(() => {
  installNetworkTrap();
  h.keywords = '';
  logged = [];
  vi.useFakeTimers(); vi.setSystemTime(NOW);
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { logged.push(a); });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

// ===========================================================================

describe('the stored evidence contains every figure the question asked for', () => {
  it('The Citizen carries all three, in one sentence', () => {
    const c = find('The Citizen').content;
    expect(has(c, APPLICATIONS)).toBe(true);
    expect(has(c, PARENTS)).toBe(true);
    expect(has(c, LEARNERS)).toBe(true);
    expect(c).toMatch(/parents can apply to more than one school/i);
  });

  it('eNCA independently carries all three', () => {
    const c = find('eNCA').content;
    expect(has(c, APPLICATIONS)).toBe(true);
    expect(has(c, PARENTS)).toBe(true);
    expect(has(c, LEARNERS)).toBe(true);
    expect(c).toMatch(/does not represent the number of individual learners/i);
  });

  it('no cited article mentions the ANC or an election', () => {
    for (const r of rows) {
      expect(r.content, `${r.source} must not mention ANC`).not.toMatch(/\bANC\b/);
      expect(r.content, `${r.source} must not mention elections`).not.toMatch(/election/i);
    }
  });
});

// ---------------------------------------------------------------------------
// THE FAILURE, REPRODUCED THROUGH THE REAL PATH.
// ---------------------------------------------------------------------------

describe('under the ordinary 400-character ceiling the figures do not arrive', () => {
  it('cuts an unmatched article at the ordinary ceiling: applications in, the other two out', async () => {
    // Same articles, same retrieval, but the question does not match them, so
    // they are recency-only and cut at ARTICLE_EXCERPT_MAX_CHARS. This is the
    // shape of the 2026-09-09 request, where the answer gave 805,688 exactly,
    // quoted the lead's rounded "more than 346,000" and said the parent count
    // was not in the evidence.
    //
    // Asserted on the CONTEXT's excerpts rather than the assembled prompt.
    // Recency-only articles are not primary evidence, so once the fixed
    // instruction text grew the request no longer fits under the soft target
    // with their excerpts attached and the excerpt trim removes them before the
    // prompt is returned. The cut this test is about happens upstream of that,
    // at buildArticleExcerpt, and is still checked through the real retrieval
    // path. The negative half is still asserted on the prompt, where it holds
    // for both reasons at once.
    const ctx = await contextFor(UNRELATED);
    expect(ctx.top_articles.every((a) => !a.question_relevant)).toBe(true);

    const excerpts = ctx.top_articles.map((a) => a.excerpt ?? '').join('\n');
    expect(has(excerpts, APPLICATIONS), 'applications survive a 400-char cut').toBe(true);
    expect(has(excerpts, PARENTS), 'parents do NOT').toBe(false);
    expect(has(excerpts, LEARNERS), 'learners do NOT').toBe(false);

    const system = buildSystemPrompt(ctx, [], 'query', 2_000);
    expect(has(system, PARENTS), 'parents never reach the request').toBe(false);
    expect(has(system, LEARNERS), 'learners never reach the request').toBe(false);
  });

  it('names the cut: both figures sit beyond 400 characters of the stored body', () => {
    // The direct measurement behind the diagnosis, on the real cutter.
    for (const source of ['The Citizen', 'eNCA']) {
      const body = { summary: null, content: find(source).content };
      const ordinary = buildArticleExcerpt(body, ARTICLE_EXCERPT_MAX_CHARS).excerpt!;
      const relevant = buildArticleExcerpt(body, RELEVANT_ARTICLE_EXCERPT_MAX_CHARS).excerpt!;

      expect(ordinary.length).toBeLessThanOrEqual(ARTICLE_EXCERPT_MAX_CHARS);
      expect(has(ordinary, PARENTS), `${source} parents at 400`).toBe(false);
      expect(has(ordinary, LEARNERS), `${source} learners at 400`).toBe(false);

      expect(relevant.length).toBeLessThanOrEqual(RELEVANT_ARTICLE_EXCERPT_MAX_CHARS);
      expect(has(relevant, PARENTS), `${source} parents at 1000`).toBe(true);
      expect(has(relevant, LEARNERS), `${source} learners at 1000`).toBe(true);
    }
  });
});

describe('REGRESSION: with the question matched, every requested figure is delivered', () => {
  it('all three quantities reach the assembled request', async () => {
    const ctx = await contextFor(Q1);
    expect(ctx.top_articles.some((a) => a.question_relevant)).toBe(true);

    const system = buildSystemPrompt(ctx, [], 'query', 2_000);
    expect(has(system, APPLICATIONS), 'applications figure').toBe(true);
    expect(has(system, PARENTS), 'parents figure').toBe(true);
    expect(has(system, LEARNERS), 'learners figure').toBe(true);
  });

  it('the multiple-applications caveat is delivered with them', async () => {
    // Applications, parents and learners count different things. The sentence
    // carrying that distinction has to arrive for the difference to be
    // available at all — a figure without it invites exactly the comparison
    // the answer must not make.
    const ctx = await contextFor(Q1);
    const system = buildSystemPrompt(ctx, [], 'query', 2_000);
    expect(system).toMatch(/apply to more than one school|does not represent the number of individual learners/i);
  });

  it('the exact available-spaces figure now arrives instead of only the headline', async () => {
    // 405 627 sits at character 848 of The Citizen's body. Under the old
    // ceiling only the rounded "405,000" from the HEADLINE survived, and the
    // delivered answer performed arithmetic across a headline number and a
    // body number. Both are present now, which is the point: the exact figure
    // is available rather than only its rounding.
    const ctx = await contextFor(Q1);
    const system = buildSystemPrompt(ctx, [], 'query', 2_000);
    expect(has(system, SPACES)).toBe(true);
  });

  it('is a HEAD WINDOW, not passage selection', () => {
    // The limitation this correction does not remove. A figure beyond 1,000
    // characters is still missed, however well it matches the question.
    const body = 'x'.repeat(1_200) + ' 999999 tail';
    const cut = buildArticleExcerpt({ summary: null, content: body }, RELEVANT_ARTICLE_EXCERPT_MAX_CHARS);
    expect(cut.excerpt).not.toContain('999999');
    expect(cut.truncated).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// THE BUDGET IS UNCHANGED. 1,000 IS A CEILING, NOT AN ENTITLEMENT.
// ---------------------------------------------------------------------------

describe('the combined budget and the final ceiling still bound the request', () => {
  const longBody = (n: number) =>
    `Gauteng Education Department did receive 2027 admissions applications report number ${n}. `
    + 'Gauteng school placement applications for Grade 1 and Grade 8 continue. '.repeat(40);

  const manyRelevant = (): SynthArticle[] => [
    ...rows.map(toSynth),
    ...[1, 2, 3].map((n) => ({
      ev: `extra-${n}` as Ev, id: `extra-${n}`,
      title: `Gauteng admissions applications placement update ${n}`,
      content: longBody(n), summary: null,
      source_name: `Filler ${n}`, platform: 'rss',
      published_at: new Date(NOW - 3_600_000).toISOString(),
      created_at: new Date(NOW - 3_600_000).toISOString(),
      url: `https://filler.example/${n}`,
      issue_categories: [], dominant_themes: [],
      entity_mentions: [], province_tags: ['gauteng'],
    } as SynthArticle)),
  ];

  it('six competing articles do not each receive 1,000 characters', async () => {
    const ctx = await contextFor(Q1, manyRelevant());
    const relevant = ctx.top_articles.filter((a) => a.question_relevant);
    expect(relevant.length).toBeGreaterThanOrEqual(4);

    buildSystemPrompt(ctx, [], 'query', 2_000);
    const selection = logged.find((a) => a[0] === '[agent-prompt] excerpt selection')?.[1] as {
      articles: Array<{ excerpt_chars: number; excerpt_state: string }>;
      total_excerpt_budget_chars: number;
    };

    const rendered = selection.articles.filter((a) => a.excerpt_state === 'rendered');
    const total = rendered.reduce((sum, a) => sum + a.excerpt_chars, 0);

    // The ceiling is per article; the sum is what is actually scarce.
    expect(total).toBeLessThanOrEqual(selection.total_excerpt_budget_chars);
    expect(rendered.length).toBeLessThan(selection.articles.length);
    expect(rendered.some((a) => a.excerpt_chars < RELEVANT_ARTICLE_EXCERPT_MAX_CHARS)).toBe(true);
  });

  it('holds the final input ceiling with the larger excerpts in play', async () => {
    const ctx = await contextFor(Q1, manyRelevant());
    const extraChars = 8_000;
    const system = buildSystemPrompt(ctx, [], 'query', extraChars);
    const finalEstimate = Math.ceil(system.length / 4) + Math.ceil(extraChars / 4);
    expect(finalEstimate).toBeLessThanOrEqual(FINAL_INPUT_TOKEN_BUDGET);
  });

  it('keeps ordinary articles at the ordinary ceiling in the same request', async () => {
    // A mixed request: the question matches some articles and not others. The
    // unmatched ones must not quietly inherit the larger ceiling.
    const ctx = await contextFor(Q1, [
      ...rows.map(toSynth),
      {
        ev: 'offtopic' as Ev, id: 'offtopic',
        title: 'Reservoir maintenance schedule published',
        content: 'Water utility maintenance notice. '.repeat(60), summary: null,
        source_name: 'Utility Wire', platform: 'rss',
        published_at: new Date(NOW - 7_200_000).toISOString(),
        created_at: new Date(NOW - 7_200_000).toISOString(),
        url: 'https://utility.example/1',
        issue_categories: [], dominant_themes: [],
        entity_mentions: [], province_tags: ['gauteng'],
      } as SynthArticle,
    ]);

    const offtopic = ctx.top_articles.find((a) => a.id === 'offtopic')!;
    expect(offtopic.question_relevant).toBe(false);
    expect((offtopic.excerpt ?? '').length).toBeLessThanOrEqual(ARTICLE_EXCERPT_MAX_CHARS);
  });
});

// ---------------------------------------------------------------------------
// RELEVANCE MUST SURVIVE DE-DUPLICATION.
// ---------------------------------------------------------------------------

describe('a de-duplicated article keeps the relevance it was retrieved with', () => {
  // Both copies are cut by the real cutter from the same stored row, at the two
  // real ceilings — the situation partitionEvidence has to resolve.
  const citizen = find('The Citizen');
  const atOrdinary = buildArticleExcerpt({ summary: null, content: citizen.content }, ARTICLE_EXCERPT_MAX_CHARS);
  const atRelevant = buildArticleExcerpt({ summary: null, content: citizen.content }, RELEVANT_ARTICLE_EXCERPT_MAX_CHARS);

  const base = {
    id: citizen.id, title: citizen.title.slice(0, 100), source: citizen.source,
    source_type: 'article', platform: 'rss',
    published_at: citizen.published_at, created_at: citizen.published_at,
    category: null, url: citizen.url, sentiment_score: 0,
    entity_names: [], entity_mentions: [],
  };

  const ctxWith = (top: unknown[], historical: unknown[]) => ({
    client: { id: 'c1', name: 'C', plan: 'free' }, client_memory: [], pinned_article: null,
    query_time_window: '48h',
    query_time_window_start: new Date(NOW - 48 * 3_600_000).toISOString(),
    latest_timestamp_used: null, watchlist: [], recent_alerts: [],
    top_articles: top, entity_registry_matches: [], entity_confidence_signals: [],
    relevant_historical_articles: historical, recent_narratives: [], proxy_risk_candidates: [],
    older_context: [],
    pipeline_stats: { total_articles: 100, articles_last_24h: 50, active_feeds: 25 },
    article_context_label: 'last 48 hours',
    context_window_date: '2026-09-08', context_window_date_sast: '2026-09-09',
    user_query: Q1, is_document_grounded_query: false, manifesto_source_titles: [],
    has_knowledge_base_evidence: false, knowledge_chunks: [], pmg_records: [],
  } as never);

  it('does not lose the larger excerpt to arrival order', () => {
    // The recency copy arrives first and is not question-matched; the matched
    // copy arrives second and would previously have been dropped whole,
    // leaving 400 characters in the request for a row the question matched.
    const system = buildSystemPrompt(
      ctxWith(
        [{ ...base, excerpt: atOrdinary.excerpt, excerpt_truncated: true, excerpt_source_chars: citizen.content.length, question_relevant: false }],
        [{ ...base, match_reason: 'question match', excerpt: atRelevant.excerpt, excerpt_truncated: true, excerpt_source_chars: citizen.content.length, question_relevant: true }],
      ), [], 'query', 2_000);

    expect(system).toContain('duplicates_collapsed=1');
    expect(has(system, PARENTS), 'parents figure survives the collapse').toBe(true);
    expect(has(system, LEARNERS), 'learners figure survives the collapse').toBe(true);
    expect(system).toContain('question_relevant_articles_rendered=1');
  });

  it('does not overturn a deliberate shorter excerpt when relevance is unchanged', () => {
    // Both copies already relevant: the retained copy stands. Length is not the
    // test — a stored summary is preferred over a longer body on purpose, and a
    // longest-wins rule would silently reverse that.
    const system = buildSystemPrompt(
      ctxWith(
        [{ ...base, excerpt: 'Short stored summary of the briefing.', excerpt_truncated: false, excerpt_source_chars: 37, question_relevant: true }],
        [{ ...base, match_reason: 'question match', excerpt: atRelevant.excerpt, excerpt_truncated: true, excerpt_source_chars: citizen.content.length, question_relevant: true }],
      ), [], 'query', 2_000);

    expect(system).toContain('Short stored summary of the briefing.');
    expect(has(system, PARENTS)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// DIAGNOSTICS. Content-free by construction.
// ---------------------------------------------------------------------------

describe('the excerpt-selection diagnostic reports the cut without logging the text', () => {
  it('carries id, stored length, rendered length and truncation for the final selection', async () => {
    const ctx = await contextFor(Q1);
    buildSystemPrompt(ctx, [], 'query', 2_000);

    const entry = logged.find((a) => a[0] === '[agent-prompt] excerpt selection');
    expect(entry, 'the diagnostic is emitted').toBeTruthy();
    const payload = entry![1] as { articles: Array<Record<string, unknown>> };

    expect(payload.articles.length).toBeGreaterThan(0);
    for (const a of payload.articles) {
      expect(Object.keys(a).sort()).toEqual(
        ['excerpt_chars', 'excerpt_state', 'id', 'question_relevant', 'source_chars', 'truncated'].sort()
      );
      expect(typeof a.source_chars).toBe('number');
      expect(typeof a.excerpt_chars).toBe('number');
    }

    const citizen = payload.articles.find((a) => a.id === find('The Citizen').id)!;
    expect(citizen.source_chars).toBe(find('The Citizen').content.length);
    expect(citizen.excerpt_chars as number).toBeGreaterThan(ARTICLE_EXCERPT_MAX_CHARS);
  });

  it('logs no article text, title, source, url, question or memory', async () => {
    const ctx = await contextFor(Q1);
    buildSystemPrompt(ctx, [], 'query', 2_000);

    const payload = logged.find((a) => a[0] === '[agent-prompt] excerpt selection')![1];
    const serialised = JSON.stringify(payload);

    expect(serialised).not.toContain('Gauteng');
    expect(serialised).not.toContain('805');
    expect(serialised).not.toContain('http');
    expect(serialised).not.toContain('Citizen');
    expect(serialised).not.toMatch(/how many/i);
  });
});

// ---------------------------------------------------------------------------
// ASSEMBLED INSTRUCTIONS.
//
// What the model is TOLD, on the real assembled string both routes send. Not
// evidence that a model complies: no provider is called, and no wording
// guarantees compliance. Behavioural acceptance is a live test.
// ---------------------------------------------------------------------------
const RULES = {
  completeness: /Answer every quantity the question asks for, or say which one the context lacks/i,
  exactFigure: /Use the exact figure from context/i,
  conditionalStructure: /gets the reporting and nothing else/i,
  noAttribution: /Do not attribute a position, motive, political consequence or electoral effect/i,
  unlikeCounts: /Unlike counts are not comparable/i,
  aggregate: /A national or aggregate finding does not establish a provincial, municipal or institutional one/i,
  headline: /appearing only in a headline is not a supporting passage/i,
  citation: /Every concrete claim about what is happening must cite the retrieved item/i,
  backgroundSeparation: /kept apart from local evidence/i,
  coverageCounts: /Coverage counts measure attention, not merit/i,
};

describe('the instructions both routes send', () => {
  it.each(Object.entries(RULES))('states the %s rule for a direct query', async (_name, pattern) => {
    const system = buildSystemPrompt(await contextFor(Q1), [], 'query', 0);
    expect(system).toMatch(pattern);
  });

  it('carries the same rules into the morning-brief request type', async () => {
    const system = buildSystemPrompt(await contextFor(Q1), [], 'morning_brief', 0);
    for (const pattern of Object.values(RULES)) expect(system).toMatch(pattern);
  });

  it('does not mandate analytical sections for a plain factual request', async () => {
    const system = buildSystemPrompt(await contextFor(Q1), [], 'query', 0);
    expect(system).not.toMatch(/STRUCTURE YOUR RESPONSE/i);
    expect(system).toMatch(/Never add a section because the shape is available/i);
  });

  it('does not name the analytical sections it forbids', async () => {
    // The delivered Q3 answer produced "Key entities", "Risk and watchpoint"
    // and "Next 24h" in that order, and the ONLY place those names appeared in
    // the builder was the rule prohibiting them. Whether the enumeration caused
    // the output is a HYPOTHESIS — a starved evidence path is at least as
    // plausible, and no experiment here separates them. Removing the names is
    // cheap and loses nothing either way, so the rule now describes the
    // behaviour instead of listing the template.
    const system = buildSystemPrompt(await contextFor(Q1), [], 'query', 0);
    for (const name of ['Current read', 'Key entities', 'Risk / watchpoint', 'Next 24h']) {
      expect(system, `${name} must not be named on the query path`).not.toContain(name);
    }
  });

  it('keeps an explicitly analytical request structured, but evidence-bound', async () => {
    const ctx = await contextFor(Q1);
    const brief = buildSystemPrompt(ctx, [], 'morning_brief', 0);
    expect(brief).toMatch(/STRUCTURE YOUR RESPONSE EXACTLY AS/i);
    expect(brief).toMatch(/tied directly to evidence already listed/i);

    const weekly = buildSystemPrompt(ctx, [], 'weekly_summary', 0);
    expect(weekly).toMatch(/FORWARD LOOK/);
    expect(weekly).toMatch(/No forward indicators are supported by the retrieved evidence/i);
  });

  it('states the unavailable-quantity path rather than only forbidding invention', async () => {
    const system = buildSystemPrompt(await contextFor(Q1), [], 'query', 0);
    expect(system).toMatch(/say which one the context lacks/i);
    expect(system).toMatch(/Insufficient OpenPulse context to answer this question/);
  });

  it('is general, not written around this question', async () => {
    const system = buildSystemPrompt(await contextFor(Q1), [], 'query', 0);
    // Every rule must appear (the it.each above proves that). Here the point is
    // that the LINES carrying them are general. Rules may share a line — some
    // were consolidated deliberately — so the count of lines is not asserted
    // against the count of rules.
    const ruleLines = system.split('\n').filter((l) => Object.values(RULES).some((p) => p.test(l)));
    expect(ruleLines.length).toBeGreaterThan(0);
    for (const pattern of Object.values(RULES)) expect(system).toMatch(pattern);
    for (const line of ruleLines) {
      expect(line).not.toMatch(/gauteng/i);
      expect(line).not.toMatch(/805|357|346|405/);
      expect(line).not.toMatch(/admission|grade 1|grade 8/i);
    }
  });
});
