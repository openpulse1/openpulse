import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';
import { verifyCronSecret } from '@/lib/auth/cron';
import { loadEntities, classifyArticle, matchesContextKeywords } from '@/lib/ai/keyword-classifier';
import { classifyWithLLM } from '@/lib/ai/classifier';
import type { Article, Entity, EntityMention } from '@/types';

export const maxDuration = 300;

async function matchLLMEntityNamesToIds(
  names: string[],
  entities: Entity[]
): Promise<EntityMention[]> {
  if (!names.length) return [];
  const matches: EntityMention[] = [];
  for (const name of names) {
    const ent = entities.find((e) =>
      e.name.toLowerCase().includes(name.toLowerCase()) ||
      name.toLowerCase().includes(e.name.toLowerCase().split(' ')[0])
    );
    if (ent) matches.push({ entity_id: ent.id, sentiment_score: 0, confidence: 0.6 });
  }
  return matches;
}

export async function POST(request: NextRequest) {
  return handle(request);
}

export async function GET(request: NextRequest) {
  return handle(request);
}

async function handle(request: NextRequest) {
  if (!verifyCronSecret(request.headers.get('authorization'), request.headers.get('x-cron-secret'))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { searchParams } = new URL(request.url);
  const batchSize = Math.min(parseInt(searchParams.get('batch_size') ?? '100', 10), 500);
  const offset = parseInt(searchParams.get('offset') ?? '0', 10);

  const db = createServiceClient();
  const entities = await loadEntities(db);
  if (entities.length === 0) {
    return NextResponse.json({ error: 'No active entities' }, { status: 500 });
  }

  // Cast widest net: pull all stages except 'llm' (fully processed).
  // In-memory skip handles already-tagged articles.
  const { data: articles } = await db
    .from('articles')
    .select('id, title, summary, content, entity_mentions, classifier_stage, published_at')
    .in('classifier_stage', ['unprocessed', 'no_match', 'keyword', 'failed'])
    .order('published_at', { ascending: false })
    .range(offset, offset + batchSize - 1);

  let processed = 0;
  let tagged = 0;
  let skipped = 0;
  let llmTagged = 0;
  let skipLogged = 0;

  for (const article of (articles ?? []) as Article[]) {
    processed++;

    // In-memory skip — only skip if already fully LLM-classified with real mentions
    const shouldSkip = article.classifier_stage === 'llm'
      && Array.isArray(article.entity_mentions)
      && article.entity_mentions.length > 0;
    if (shouldSkip) {
      if (skipLogged < 5) {
        console.log(`[backfill/classify] Skip reason for ${article.id}: entity_mentions =`, JSON.stringify(article.entity_mentions));
        skipLogged++;
      }
      skipped++;
      continue;
    }

    // Stage 1: keyword classifier
    const kwMentions = classifyArticle(article.title, article.summary, article.content, entities);
    const searchText = [article.title, article.summary, article.content].filter(Boolean).join(' ');
    const contextMatch = kwMentions.length === 0 && matchesContextKeywords(searchText);

    let finalMentions: EntityMention[] = kwMentions;
    let stage: 'keyword' | 'no_match' | 'llm' = kwMentions.length > 0 ? 'keyword' : 'no_match';

    // Stage 2: LLM fallback for no-match or context-only
    if (kwMentions.length === 0 && contextMatch) {
      try {
        const llmOut = await classifyWithLLM(article.title ?? '', article.content ?? '', article.id);
        if (llmOut.isRelevant && llmOut.entities.length > 0) {
          const llmMentions = await matchLLMEntityNamesToIds(llmOut.entities, entities);
          if (llmMentions.length > 0) {
            finalMentions = llmMentions.map((m) => ({ ...m, sentiment_score: llmOut.sentiment }));
            stage = 'keyword';
            llmTagged++;
          }
        }
      } catch (err) {
        console.error(`[backfill/classify] LLM failed id=${article.id} err=${err instanceof Error ? err.message : err}`);
      }
    }

    if (finalMentions.length === 0) {
      // Still no match — mark as no_match so future runs don't retry
      await db
        .from('articles')
        .update({ classifier_stage: 'no_match', model_used: null })
        .eq('id', article.id);
      skipped++;
      continue;
    }

    await db
      .from('articles')
      .update({
        entity_mentions: finalMentions,
        classifier_stage: stage,
        classifier_confidence: 0.3,
        model_used: stage === 'keyword' ? 'keyword-v1' : null,
      })
      .eq('id', article.id);
    tagged++;
  }

  console.log(`[backfill/classify] offset=${offset} processed=${processed} tagged=${tagged} llm_tagged=${llmTagged} skipped=${skipped}`);

  return NextResponse.json({
    processed,
    tagged,
    llm_tagged: llmTagged,
    skipped,
    offset_next: offset + batchSize,
  });
}
