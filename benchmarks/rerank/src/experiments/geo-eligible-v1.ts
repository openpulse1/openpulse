import * as D1 from '@/lib/ai/agent-context';
import { tagProvinces } from '@/lib/geo/tagger';
import type { AgentContext } from '@/types';
import type { FrozenPool } from '../pools';
import { variantContext } from '../ranking';

// EXPERIMENT geo-eligible-ranking-v1 — isolated, offline, not active anywhere.
// See experiments/geo-eligible-v1/PROPOSAL.md.
//
// BOUNDARY CHANGED. For a province-scoped question, D1's evidence tier combines
// geography with a lexical topic gate: a geographically eligible article that
// matches no question term, no municipal cue and no retrieval flag is `recency`,
// sorted below out-of-area material. Here that topic gate is removed ONLY among
// geographically eligible articles, so the supplied rank decides topic among
// them. Nothing else changes:
//   - the candidates are the frozen pool's, unchanged: tenant, time window and
//     province filter were fixed at retrieval;
//   - geographic classification is read from the pool, never computed from rank;
//   - an article that is not geographically eligible keeps D1's tier whatever
//     its rank, so a relevance score cannot establish geographic applicability;
//   - stored text, provenance fields and the request's candidate and passage
//     budgets are untouched; an article with no stored text still has no excerpt.
//
// The excerpt ceiling is a declared policy, never a side effect:
//   'unchanged'   every article keeps the excerpt D1 built for it (a promoted
//                 article keeps the 400-character ceiling of its D1 tier);
//   'eligibility' a promoted article is excerpted at the local ceiling (1,000),
//                 as a local-tier article is in production. Reported as its own arm.

export const EXPERIMENT_ID = 'geo-eligible-ranking-v1';

/**
 * Geographic classifications (classifyGeoFocus) that qualify an article for the
 * experimental local pool on a province-scoped question.
 *   primary   the lead names only the queried province: reporting from there
 *   shared    the lead names the queried province and another: still reporting from there
 * Not eligible:
 *   incidental  tagged with the province, but the lead is about somewhere else
 *   none        not tagged with the queried province
 */
export const GEOGRAPHICALLY_ELIGIBLE: ReadonlySet<string> = new Set(['primary', 'shared']);

export type CeilingPolicy = 'unchanged' | 'eligibility';
type Tier = NonNullable<AgentContext['top_articles'][number]['evidence_tier']>;
export type TierChange = { index: number; from: Tier; to: Tier; excerpt_chars_from: number; excerpt_chars_to: number };

export function experimentalContext(pool: FrozenPool, order: number[], policy: { ceiling: CeilingPolicy }): { context: AgentContext; changes: TierChange[] } {
  const base = variantContext(pool, 'C', order);
  if (tagProvinces(pool.question).length === 0) return { context: base, changes: [] };
  const changes: TierChange[] = [];
  const top_articles = base.top_articles.map((article, index) => {
    const candidate = pool.candidates[index]!;
    if (!GEOGRAPHICALLY_ELIGIBLE.has(candidate.geo_focus) || article.evidence_tier === 'local') return article;
    if (article.evidence_tier !== 'recency') {
      throw new Error(`EXPERIMENT_INVARIANT: an eligible article reached tier ${article.evidence_tier}`);
    }
    const excerptFrom = (article.excerpt ?? '').length;
    const rebuilt = policy.ceiling === 'eligibility' ? D1.buildArticleExcerpt(candidate.row, D1.RELEVANT_ARTICLE_EXCERPT_MAX_CHARS) : null;
    const promoted = rebuilt
      ? { ...article, evidence_tier: 'local' as const, excerpt: rebuilt.excerpt, excerpt_truncated: rebuilt.truncated, excerpt_source_chars: rebuilt.sourceChars }
      : { ...article, evidence_tier: 'local' as const };
    changes.push({ index, from: article.evidence_tier, to: 'local', excerpt_chars_from: excerptFrom, excerpt_chars_to: (promoted.excerpt ?? '').length });
    return promoted;
  });
  return { context: { ...base, top_articles }, changes };
}
