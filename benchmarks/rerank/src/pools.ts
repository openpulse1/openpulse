import { createHash } from 'node:crypto';
import * as D1 from '@/lib/ai/agent-context';
import * as D0 from 'd0:agent-context';
import { makeSupabase, type SynthArticle } from '@/__tests__/agent-eval/harness';
import type { AgentContext } from '@/types';
import { labelFor, matchesId, type Case } from './cases';

type TopArticle = AgentContext['top_articles'][number];

export const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');

/** The deterministic keyword fallback production uses when extraction fails.
 *  Live keywords come from a model call that is neither logged nor repeatable,
 *  so every stage of this benchmark uses this instead — for all variants. */
export const fallbackKeywords = (question: string): string =>
  question.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();

export type FrozenCandidate = {
  id: string;
  url: string;
  row: SynthArticle;
  /** The context entry exactly as the retrieval stage built it. Its ranking
   *  fields are recomputed per variant; the rest is used unchanged. */
  entry: TopArticle;
  geo_focus: NonNullable<TopArticle['geo_focus']>;
  /** Held fixed for EVERY ranking variant: a retrieval output, not a ranking one. */
  question_relevant: boolean;
  in_pool_d0: boolean;
  in_pool_d1: boolean;
  question_relevant_d0: boolean;
};

export type RetrievalSide = {
  pool_size: number;
  relevance_queries: number;
  designated_in_pool: Record<string, boolean>;
};

export type FrozenPool = {
  case_id: string;
  question: string;
  instant_utc: string;
  keyword_mode: 'deterministic_fallback';
  /** All variants rank this exact list, in this order. */
  candidates: FrozenCandidate[];
  context_template: Omit<AgentContext, 'top_articles'>;
  retrieval: { d0: RetrievalSide; d1: RetrievalSide; union_size: number; only_d0: string[]; only_d1: string[] };
};

const relevanceQueries = (log: string[]): number =>
  log.filter((l) => l.startsWith('articles[') && /(^|[,[])or([,\]]|$)/.test(l)).length;

async function retrieveWith(
  build: typeof D1.buildAgentContext, c: Case, corpus: SynthArticle[],
): Promise<{ context: AgentContext; log: string[] }> {
  const { client, log } = makeSupabase({ articles: corpus, entities: [] });
  const context = await build('client-1', c.question, client as never);
  return { context, log };
}

/**
 * Stage R — candidate retrieval, D0 against D1, on the same frozen corpus at
 * the same instant. The caller owns the clock (fake timers set to the case
 * instant) and the module mocks (search and keyword extraction).
 */
export async function retrieveAndFreeze(c: Case): Promise<FrozenPool> {
  const corpus = c.corpus();
  const d0 = await retrieveWith(D0.buildAgentContext as typeof D1.buildAgentContext, c, corpus);
  const d1 = await retrieveWith(D1.buildAgentContext, c, corpus);

  const byId = new Map(corpus.map((r) => [r.id, r]));
  const d0Entries = new Map(d0.context.top_articles.map((a) => [a.id!, a]));
  const d1Entries = new Map(d1.context.top_articles.map((a) => [a.id!, a]));
  const ids = [...new Set([...d0Entries.keys(), ...d1Entries.keys()])];

  const candidates: FrozenCandidate[] = ids.map((id) => {
    const d1Entry = d1Entries.get(id);
    const d0Entry = d0Entries.get(id);
    const entry = (d1Entry ?? d0Entry)!;
    return {
      id,
      url: entry.url ?? '',
      row: byId.get(id)!,
      entry,
      // Geographic focus is the same function in D0 and D1; take whichever built it.
      geo_focus: (entry.geo_focus ?? 'none') as FrozenCandidate['geo_focus'],
      question_relevant: Boolean(d1Entry?.question_relevant),
      in_pool_d0: Boolean(d0Entry),
      in_pool_d1: Boolean(d1Entry),
      question_relevant_d0: Boolean(d0Entry?.question_relevant),
    };
  });

  // A neutral, variant-independent order: newest first, then id. It is only
  // the final tie-breaker inside the prompt's sort.
  candidates.sort((a, b) =>
    (Date.parse(b.row.published_at ?? b.row.created_at) - Date.parse(a.row.published_at ?? a.row.created_at))
    || a.id.localeCompare(b.id));

  const designatedIn = (entries: Map<string, TopArticle>): Record<string, boolean> =>
    Object.fromEntries(Object.keys(c.designated).map((key) => [key, [...entries.keys()].some((id) => matchesId(id, key))]));

  const template: Partial<AgentContext> = { ...d1.context };
  delete template.top_articles;
  return {
    case_id: c.id,
    question: c.question,
    instant_utc: c.instantUtc,
    keyword_mode: 'deterministic_fallback',
    candidates,
    context_template: template as Omit<AgentContext, 'top_articles'>,
    retrieval: {
      d0: { pool_size: d0Entries.size, relevance_queries: relevanceQueries(d0.log), designated_in_pool: designatedIn(d0Entries) },
      d1: { pool_size: d1Entries.size, relevance_queries: relevanceQueries(d1.log), designated_in_pool: designatedIn(d1Entries) },
      union_size: candidates.length,
      only_d0: candidates.filter((x) => x.in_pool_d0 && !x.in_pool_d1).map((x) => x.id),
      only_d1: candidates.filter((x) => x.in_pool_d1 && !x.in_pool_d0).map((x) => x.id),
    },
  };
}

/** A labelling template for the frozen pool: every candidate, with enough text
 *  to judge, and the designated labels pre-filled. Blank labels block a live
 *  run for any case that requires full labels. */
export function labelTemplate(c: Case, pool: FrozenPool, poolSha: string) {
  return {
    case_id: c.id,
    frozen_pool_sha256: poolSha,
    allowed: ['municipal_in_province', 'municipal_other_province', 'wrong_province_content', 'geography_only', 'headline_only', 'q1_figures', 'other'],
    labels: pool.candidates.map((x) => ({
      id: x.id,
      title: x.row.title,
      source: x.row.source_name,
      published_at: x.row.published_at,
      province_tags: x.row.province_tags,
      opening: `${x.row.summary ?? x.row.content ?? ''}`.replace(/\s+/g, ' ').slice(0, 280),
      label: labelFor(c, x.id),
    })),
  };
}
