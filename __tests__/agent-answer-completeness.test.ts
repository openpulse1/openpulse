import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentContext } from '@/types';
import { buildSystemPrompt } from '@/lib/ai/agent-prompt';
import articles from './fixtures/q1-articles.json';

// ---------------------------------------------------------------------------
// Q1 acceptance failure, 2026-09-08 16:15 UTC — evidence delivery.
//
// SCOPE OF PROOF. These tests RECONSTRUCT assembly from the real stored
// articles and show what survives it. They do NOT capture the live request that
// was actually sent on 2026-09-08 — that string was never recorded, and the
// inputs here are re-created rather than replayed. They also cannot establish
// what a model would answer: no provider is called, and a stubbed answer would
// prove nothing about real-model behaviour.
//
// Production diagnostics for that request, for orientation only:
//   relevance_matched: 3, question_relevant_articles_rendered: 3,
//   articles_removed_for_budget: 9, excerpt budget 3000 chars.
// ---------------------------------------------------------------------------

type Row = { id: string; title: string; source: string; published_at: string; url: string; content: string };
const rows = articles as Row[];
const find = (s: string) => rows.find((r) => r.source === s)!;

// Sources differ in separator: The Citizen writes "805 688", eNCA "805,688".
// A figure is present if EITHER form appears; asserting one form only was my
// own error and hid that eNCA carries all three.
const has = (text: string, digits: string) =>
  text.includes(digits.replace(/\D/g, '').replace(/^(\d{3})(\d{3})$/, '$1 $2'))
  || text.includes(digits.replace(/\D/g, '').replace(/^(\d{3})(\d{3})$/, '$1,$2'));
const APPLICATIONS = '805688';
const PARENTS = '357468';
const LEARNERS = '346877';
const SPACES = '405627';

function ctxFrom(list: Row[]): AgentContext {
  return {
    client: { id: 'c1', name: 'C', plan: 'free' }, client_memory: [], pinned_article: null,
    query_time_window: '48h', query_time_window_start: null, latest_timestamp_used: null,
    watchlist: [], recent_alerts: [],
    top_articles: list.map((r) => ({
      id: r.id, title: r.title.slice(0, 100), source: r.source, source_type: 'article',
      platform: 'rss', published_at: r.published_at, created_at: r.published_at,
      category: null, url: r.url, sentiment_score: 0, entity_names: [], entity_mentions: [],
      excerpt: r.content, excerpt_truncated: false, question_relevant: true,
    })),
    entity_registry_matches: [], entity_confidence_signals: [],
    relevant_historical_articles: [], recent_narratives: [], proxy_risk_candidates: [],
    older_context: [],
    pipeline_stats: { total_articles: 100, articles_last_24h: 50, active_feeds: 25 },
    article_context_label: 'last 48 hours',
    context_window_date: '2026-09-08', context_window_date_sast: '2026-09-08',
    user_query: 'How many applications, from how many parents, representing how many pupils?',
    is_document_grounded_query: false, manifesto_source_titles: [],
    has_knowledge_base_evidence: false, knowledge_chunks: [], pmg_records: [],
  } as AgentContext;
}

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('the stored evidence contains every figure the question asked for', () => {
  it('The Citizen carries all three, in one sentence', () => {
    const c = find('The Citizen').content;
    expect(has(c, APPLICATIONS)).toBe(true);
    expect(has(c, PARENTS)).toBe(true);
    expect(has(c, LEARNERS)).toBe(true);
    // …and states the distinction the answer ignored.
    expect(c).toMatch(/parents can apply to more than one school/i);
  });

  it('eNCA independently carries all three', () => {
    const c = find('eNCA').content;
    expect(has(c, APPLICATIONS)).toBe(true);
    expect(has(c, PARENTS)).toBe(true);
    expect(has(c, LEARNERS)).toBe(true);
    // eNCA does not merely omit the trap — it warns against it explicitly.
    expect(c).toMatch(/does not represent the number of individual learners/i);
  });

  it('no cited article mentions the ANC or an election', () => {
    for (const r of rows) {
      expect(r.content, `${r.source} must not mention ANC`).not.toMatch(/\bANC\b/);
      expect(r.content, `${r.source} must not mention elections`).not.toMatch(/election/i);
    }
  });
});

describe('REGRESSION: every requested figure must reach the provider request', () => {
  it('all three figures survive assembly of the three retrieved articles', () => {
    const system = buildSystemPrompt(ctxFrom(rows), [], 'query', 2_000);
    expect(has(system, APPLICATIONS), 'applications figure').toBe(true);
    expect(has(system, PARENTS), 'parents figure').toBe(true);
    expect(has(system, LEARNERS), 'learners figure').toBe(true);
  });

  it('the sentence distinguishing applications from learners survives', () => {
    // Applications and learners count different things, so comparing an
    // application total against a places total says nothing either way. The
    // sentence carrying that distinction has to survive assembly for the
    // difference to be available at all.
    const system = buildSystemPrompt(ctxFrom(rows), [], 'query', 2_000);
    expect(system).toMatch(/apply to more than one school/i);
  });

  it('DOCUMENTED: the exact available-spaces figure is truncated away', () => {
    // 405 627 sits later in The Citizen's body than the excerpt budget reaches,
    // so it does NOT arrive. The delivered answer nonetheless compared 805,688
    // applications with "405,000 spaces" — a rounded number available only from
    // the HEADLINE, which is rendered in full on every article line.
    //
    // This is the asymmetry worth naming: the exact figure was cut, the rounded
    // headline survived, and arithmetic was performed across the two.
    const system = buildSystemPrompt(ctxFrom(rows), [], 'query', 2_000);
    expect(has(system, SPACES)).toBe(false);
    expect(system).toContain('405,000');            // from the title, not the body
  });
});

// ---------------------------------------------------------------------------
// ASSEMBLED INSTRUCTIONS.
//
// These assert what the model is TOLD, on the real assembled string both routes
// send. They are not evidence that a model complies — no provider is called,
// and no wording here guarantees compliance. Behavioural acceptance is a live
// test, listed separately in the report.
// ---------------------------------------------------------------------------
const RULES = {
  completeness: /Answer every quantity the question asks for, or say which one the context lacks/i,
  exactFigure: /Use the exact figure from context/i,
  conditionalStructure: /a direct factual question gets a direct answer only/i,
  noAttribution: /Do not attribute a position, motive, political consequence or electoral effect/i,
  unlikeCounts: /Unlike counts are not comparable/i,
  aggregate: /An aggregate total does not establish local sufficiency/i,
  headline: /appearing only in a headline is not a supporting passage/i,
};

describe('the instructions both routes send', () => {
  it.each(Object.entries(RULES))('states the %s rule for a direct query', (_name, pattern) => {
    const system = buildSystemPrompt(ctxFrom(rows), [], 'query', 0);
    expect(system).toMatch(pattern);
  });

  it('carries the same rules into the morning-brief request type', () => {
    // The other provider entry point uses the same builder, so the rules must
    // not be conditional on request type.
    const system = buildSystemPrompt(ctxFrom(rows), [], 'morning_brief', 0);
    for (const pattern of Object.values(RULES)) expect(system).toMatch(pattern);
  });

  it('does not mandate analytical sections for a plain factual request', () => {
    const system = buildSystemPrompt(ctxFrom(rows), [], 'query', 0);
    // The section names may be mentioned as conditional options; what must not
    // appear is an unconditional instruction to produce them.
    expect(system).not.toMatch(/STRUCTURE YOUR RESPONSE/i);
    expect(system).toMatch(/Never fill a section because it exists/i);
  });

  it('keeps an explicitly analytical request structured, but evidence-bound', () => {
    const brief = buildSystemPrompt(ctxFrom(rows), [], 'morning_brief', 0);
    expect(brief).toMatch(/STRUCTURE YOUR RESPONSE EXACTLY AS/i);
    expect(brief).toMatch(/tied directly to evidence already listed/i);

    const weekly = buildSystemPrompt(ctxFrom(rows), [], 'weekly_summary', 0);
    expect(weekly).toMatch(/FORWARD LOOK/);
    // A forward look with no supporting evidence must be declined, not invented.
    expect(weekly).toMatch(/No forward indicators are supported by the retrieved evidence/i);
  });

  it('states the unavailable-quantity path rather than only forbidding invention', () => {
    const system = buildSystemPrompt(ctxFrom(rows), [], 'query', 0);
    expect(system).toMatch(/say which one the context lacks/i);
    expect(system).toMatch(/Insufficient OpenPulse context to answer this question/);
  });

  it('is general, not written around this question', () => {
    const system = buildSystemPrompt(ctxFrom(rows), [], 'query', 0);
    const rules = system.split('\n').filter((l) => Object.values(RULES).some((p) => p.test(l)));
    expect(rules.length).toBeGreaterThanOrEqual(7);
    for (const line of rules) {
      expect(line).not.toMatch(/gauteng/i);
      expect(line).not.toMatch(/805|357|346|405/);
      expect(line).not.toMatch(/admission|grade 1|grade 8/i);
    }
  });
});
