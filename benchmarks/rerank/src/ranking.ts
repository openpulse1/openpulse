import * as D1 from '@/lib/ai/agent-context';
import * as D0 from 'd0:agent-context';
import { tagProvinces } from '@/lib/geo/tagger';
import type { AgentContext } from '@/types';
import { fallbackKeywords, type FrozenPool } from './pools';
import { rerankDocument } from './request';

export type Variant = 'D0' | 'D1' | 'C';

/** The text every candidate is ranked on by Cohere, in frozen pool order. The
 *  passage window is the wide one for every candidate, so the reranker sees the
 *  same amount of text whatever tier the article later lands in. */
export function cohereDocuments(pool: FrozenPool): { texts: string[]; headlineOnly: boolean[] } {
  const docs = pool.candidates.map((x) => rerankDocument({
    title: x.row.title,
    passage: D1.buildArticleExcerpt(x.row, D1.RELEVANT_ARTICLE_EXCERPT_MAX_CHARS).excerpt,
  }));
  return { texts: docs.map((d) => d.text), headlineOnly: docs.map((d) => d.headlineOnly) };
}

/**
 * Builds the assembly context for one ranking variant over a frozen pool.
 *
 *  D0  released scorer (970d1fe, read from git)
 *  D1  municipal-ranking correction
 *  C   Cohere order WITHIN the D1 tiers
 *
 * Every variant receives the same candidates, the same geographic focus and
 * the same retrieval flag. Only the relevance signal differs. For C the tier
 * still comes from the deterministic rules, so a reranker can reorder evidence
 * but can never make an article local; its order is carried into the prompt's
 * own sort as an integer rank, so the real eight-article cut happens after it.
 */
export function variantContext(pool: FrozenPool, variant: Variant, cohereOrder?: number[]): AgentContext {
  if (variant === 'C' && (!cohereOrder || cohereOrder.length !== pool.candidates.length)) {
    throw new Error('C_VARIANT_REQUIRES_FULL_ORDER');
  }
  const question = pool.question;
  const terms = D1.buildRelevanceTerms(fallbackKeywords(question), question);
  const provinceScoped = tagProvinces(question).length > 0;
  const intent = D1.asksAboutLocalGovernment(question);
  const rank = new Map<number, number>();
  cohereOrder?.forEach((candidateIndex, position) => rank.set(candidateIndex, position));
  const n = pool.candidates.length;

  const top_articles = pool.candidates.map((x, i) => {
    const deterministic = variant === 'D0'
      ? D0.scoreTermOverlap(x.row, terms)
      : D1.scoreQuestionRelevance(x.row, terms, intent);
    const tier = D1.classifyEvidenceTier({
      provinceScoped,
      geoFocus: x.geo_focus,
      questionRelevant: x.question_relevant,
      overlapScore: deterministic,
    });
    const wide = tier === 'local' || tier === 'relevant';
    const { excerpt, truncated, sourceChars } = D1.buildArticleExcerpt(
      x.row, wide ? D1.RELEVANT_ARTICLE_EXCERPT_MAX_CHARS : D1.ARTICLE_EXCERPT_MAX_CHARS);
    return {
      ...x.entry,
      excerpt,
      excerpt_truncated: truncated,
      excerpt_source_chars: sourceChars,
      question_relevant: x.question_relevant,
      geo_focus: x.geo_focus,
      evidence_tier: tier,
      relevance_score: variant === 'C' ? n - rank.get(i)! : deterministic,
    };
  });
  return { ...(pool.context_template as AgentContext), top_articles };
}

/**
 * The single place a rerank outcome becomes an assembly context. A usable
 * outcome yields C; anything else yields D1 exactly, so a fallback is
 * indistinguishable from the deterministic path it falls back to.
 */
export function contextForOutcome(
  pool: FrozenPool,
  outcome: { ok: true; order: number[] } | { ok: false },
): { context: AgentContext; used: 'C' | 'D1_fallback' } {
  if (outcome.ok) return { context: variantContext(pool, 'C', outcome.order), used: 'C' };
  return { context: variantContext(pool, 'D1'), used: 'D1_fallback' };
}
