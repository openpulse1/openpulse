import * as D1 from '@/lib/ai/agent-context';
import { tagProvinces } from '@/lib/geo/tagger';
import type { AgentContext } from '@/types';
import type { FrozenPool } from '../pools';
import { variantContext } from '../ranking';

// EXPLORATORY ONLY — not the benchmark contract, not prospective acceptance
// evidence, and not application logic. Nothing outside src/exploratory and its
// spec imports this.
//
// The current C variant keeps D1's evidence tier, and for a province-scoped
// question that tier mixes two judgements: GEOGRAPHY (is the lead about the
// named province?) and a lexical TOPIC gate (did the question's words, or the
// municipal cue list, match?). A primary-geography article that fails the topic
// gate falls to `recency`, below every local and out-of-area article, so no
// order can bring it into the eight-article request.
//
// The smallest alternative keeps the geographic boundary exactly and removes
// only the topic gate from the tier: on a province-scoped question, a
// primary or shared article is `local` whatever its lexical match, so the
// ranker decides topic among local articles. Incidental and unscoped articles
// keep D1's tier, so nothing gains local authority from topic.

export const GEOGRAPHY_BOUNDED = 'geography_bounded_rerank' as const;

export function geographyBoundedContext(pool: FrozenPool, order: number[]): AgentContext {
  const base = variantContext(pool, 'C', order);
  if (tagProvinces(pool.question).length === 0) return base;
  const top_articles = base.top_articles.map((a, i) => {
    const x = pool.candidates[i]!;
    const geographicallyLocal = x.geo_focus === 'primary' || x.geo_focus === 'shared';
    if (!geographicallyLocal || a.evidence_tier === 'local') return a;
    const { excerpt, truncated, sourceChars } = D1.buildArticleExcerpt(x.row, D1.RELEVANT_ARTICLE_EXCERPT_MAX_CHARS);
    return { ...a, evidence_tier: 'local' as const, excerpt, excerpt_truncated: truncated, excerpt_source_chars: sourceChars };
  });
  return { ...base, top_articles };
}
