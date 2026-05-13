import type { SupabaseClient } from '@supabase/supabase-js';
import { analyseSentiment } from '@/lib/ai/sentiment';
import { loadEntities } from '@/lib/ai/keyword-classifier';
import type { Article, Entity, EntityMention, EntityContext } from '@/types';

const BATCH_SIZE = 100;
const MAX_RETRIES = 3;
const RETRY_COOLDOWN_MINUTES = 15;

export const SOCIAL_SOURCE_WEIGHTS: Record<string, number> = {
  bluesky: 0.7,
  reddit: 0.65,
  twitter: 0.75,
};

export async function getKeywordClassifiedArticles(
  supabase: SupabaseClient
): Promise<Article[]> {
  const cooldownThreshold = new Date(
    Date.now() - RETRY_COOLDOWN_MINUTES * 60 * 1000
  ).toISOString();

  const { data, error } = await supabase
    .from('articles')
    .select('*')
    .eq('classifier_stage', 'keyword')
    .lt('retry_count', MAX_RETRIES)
    // Safe .or: cooldownThreshold is generated server-side, not user input.
    .or(`last_retry_at.is.null,last_retry_at.lt.${cooldownThreshold}`)
    .limit(BATCH_SIZE);

  if (error) throw error;
  return data as Article[];
}

function buildEntityContext(entities: Entity[]): EntityContext[] {
  return entities.map((e) => ({
    entity_id: e.id,
    name: e.name,
    keywords: e.keywords,
  }));
}

function mergeEntityMentions(
  keywordMentions: EntityMention[],
  llmMentions: EntityMention[]
): EntityMention[] {
  const merged = new Map<string, EntityMention>();

  // Seed with keyword mentions
  for (const m of keywordMentions) {
    merged.set(m.entity_id, m);
  }

  // LLM mentions override keyword mentions (higher quality)
  for (const m of llmMentions) {
    merged.set(m.entity_id, m);
  }

  return Array.from(merged.values());
}

export async function processArticle(
  article: Article,
  entities: Entity[],
  supabase: SupabaseClient
): Promise<{ success: boolean; error?: string }> {
  const content = [article.title, article.content].filter(Boolean).join('\n\n');

  // Only pass entities that keyword stage already matched
  const matchedEntityIds = new Set(article.entity_mentions.map((m) => m.entity_id));
  const relevantEntities = entities.filter((e) => matchedEntityIds.has(e.id));
  const entityContext = buildEntityContext(relevantEntities);

  const result = await analyseSentiment(content, 'article', entityContext, article.url_hash);

  if (!result) {
    console.error(`[SENTIMENT] FAILED id=${article.id} error=All AI providers failed`);
    const newRetryCount = article.retry_count + 1;
    await supabase
      .from('articles')
      .update({
        processing_error: 'All AI providers failed',
        retry_count: newRetryCount,
        last_retry_at: new Date().toISOString(),
        // Move to terminal 'failed' stage when retries exhausted
        ...(newRetryCount >= MAX_RETRIES && { classifier_stage: 'failed' as const }),
      })
      .eq('id', article.id);

    return { success: false, error: 'All AI providers failed' };
  }

  const finalMentions = mergeEntityMentions(article.entity_mentions, result.entity_mentions);
  const avgScore = finalMentions.length > 0
    ? finalMentions.reduce((s, m) => s + m.sentiment_score, 0) / finalMentions.length
    : 0;
  console.log(`[SENTIMENT] id=${article.id} entities=${finalMentions.length} model=${result.model_used} score=${avgScore.toFixed(2)}`);

  await supabase
    .from('articles')
    .update({
      entity_mentions: finalMentions,
      dominant_themes: result.dominant_themes,
      issue_categories: result.issue_categories,
      classifier_stage: 'llm',
      classifier_confidence: result.classifier_confidence,
      model_used: result.model_used,
      processing_error: null,
      retry_count: 0,
      last_retry_at: null,
    })
    .eq('id', article.id);

  // Look up source feed weight
  let sourceWeight = 1.0;
  if (article.source_feed_id) {
    const { data: feed } = await supabase
      .from('rss_feeds')
      .select('source_weight')
      .eq('id', article.source_feed_id)
      .single();
    if (feed?.source_weight != null) {
      sourceWeight = Number(feed.source_weight);
    }
  }

  // Update daily sentiment aggregates
  const articleDate = article.published_at ?? article.created_at;
  await updateSentimentScores(finalMentions, articleDate, supabase, sourceWeight);

  return { success: true };
}

export async function updateSentimentScores(
  entityMentions: EntityMention[],
  dateStr: string,
  supabase: SupabaseClient,
  weight: number = 1.0
): Promise<void> {
  const date = new Date(dateStr);
  const periodStart = new Date(date.getFullYear(), date.getMonth(), date.getDate()).toISOString();
  const periodEnd = new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1).toISOString();

  for (const mention of entityMentions) {
    // Fetch existing row for this entity+source+day
    const { data: existing } = await supabase
      .from('sentiment_scores')
      .select('*')
      .eq('entity_id', mention.entity_id)
      .eq('source', 'rss')
      .eq('period_start', periodStart)
      .single();

    if (existing) {
      // Update running average
      const newCount = existing.sample_count + 1;
      const newAvgSentiment =
        (existing.avg_sentiment * existing.sample_count + mention.sentiment_score) / newCount;
      const newAvgConfidence =
        (existing.avg_confidence * existing.sample_count + mention.confidence) / newCount;

      await supabase
        .from('sentiment_scores')
        .update({
          avg_sentiment: newAvgSentiment,
          avg_confidence: newAvgConfidence,
          min_sentiment: Math.min(existing.min_sentiment ?? mention.sentiment_score, mention.sentiment_score),
          max_sentiment: Math.max(existing.max_sentiment ?? mention.sentiment_score, mention.sentiment_score),
          sample_count: newCount,
        })
        .eq('id', existing.id);
    } else {
      // Insert new daily row
      await supabase
        .from('sentiment_scores')
        .insert({
          entity_id: mention.entity_id,
          source: 'rss',
          period_start: periodStart,
          period_end: periodEnd,
          avg_sentiment: mention.sentiment_score,
          avg_confidence: mention.confidence,
          min_sentiment: mention.sentiment_score,
          max_sentiment: mention.sentiment_score,
          sample_count: 1,
          weight,
          dominant_themes: [],
          issue_categories: [],
        });
    }
  }
}
