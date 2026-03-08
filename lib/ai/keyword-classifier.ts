import type { SupabaseClient } from '@supabase/supabase-js';
import type { Entity, EntityMention, Article } from '@/types';

const KEYWORD_CONFIDENCE = 0.3;
const BATCH_SIZE = 50;

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildKeywordPattern(keyword: string): RegExp {
  const escaped = escapeRegex(keyword);
  return new RegExp(`\\b${escaped}\\b`, 'i');
}

export async function loadEntities(supabase: SupabaseClient): Promise<Entity[]> {
  const { data, error } = await supabase
    .from('entities')
    .select('*')
    .eq('active', true);

  if (error) throw error;
  return data as Entity[];
}

export function classifyArticle(
  title: string,
  summary: string | null,
  content: string | null,
  entities: Entity[]
): EntityMention[] {
  const searchText = [title, summary, content].filter(Boolean).join(' ');
  const mentions: EntityMention[] = [];

  for (const entity of entities) {
    const matched = entity.keywords.some((keyword) =>
      buildKeywordPattern(keyword).test(searchText)
    );

    if (matched) {
      mentions.push({
        entity_id: entity.id,
        sentiment_score: 0,
        confidence: KEYWORD_CONFIDENCE,
      });
    }
  }

  return mentions;
}

export async function getUnprocessedArticles(
  supabase: SupabaseClient
): Promise<Article[]> {
  const { data, error } = await supabase
    .from('articles')
    .select('*')
    .eq('classifier_stage', 'unprocessed')
    .limit(BATCH_SIZE);

  if (error) throw error;
  return data as Article[];
}

export async function updateArticleClassification(
  articleId: string,
  entityMentions: EntityMention[],
  supabase: SupabaseClient
): Promise<void> {
  const hasMatches = entityMentions.length > 0;

  const { error } = await supabase
    .from('articles')
    .update({
      entity_mentions: entityMentions,
      classifier_stage: hasMatches ? 'keyword' : 'no_match',
      classifier_confidence: hasMatches ? KEYWORD_CONFIDENCE : null,
      model_used: hasMatches ? 'keyword-v1' : null,
    })
    .eq('id', articleId);

  if (error) throw error;
}
