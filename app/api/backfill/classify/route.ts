import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/server';
import { verifyCronSecret } from '@/lib/auth/cron';
import { loadEntities, classifyArticle, matchesContextKeywords } from '@/lib/ai/keyword-classifier';
import { classifyWithLLM } from '@/lib/ai/classifier';
import { matchEntityNames } from '@/lib/ai/entity-name-matcher';
import { stageExtractedNames } from '@/lib/entities/surface-observations';
import { sha256 } from '@/lib/entities/discovery';
import type { Article, Entity, EntityMention } from '@/types';

export const maxDuration = 300;

/** Bind the LLM's extracted names to entities by exact normalised match.
 *  Names that match no entity, or more than one, are left unresolved rather
 *  than guessed; see lib/ai/entity-name-matcher.ts for why. */
async function matchLLMEntityNamesToIds(
  names: string[],
  entities: Entity[]
): Promise<EntityMention[]> {
  return matchEntityNames(names, entities);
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
    .select('id, url, platform, title, summary, content, entity_mentions, classifier_stage, published_at')
    .in('classifier_stage', ['unprocessed', 'no_match', 'keyword', 'failed'])
    .order('published_at', { ascending: false })
    .range(offset, offset + batchSize - 1);

  let processed = 0;
  let tagged = 0;
  let skipped = 0;
  let llmTagged = 0;
  let skipLogged = 0;
  let discoveryStored = 0;
  let discoveryFailed = 0;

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
        if (process.env.ENTITY_DISCOVERY_ENABLED === 'true' && article.platform === 'rss') {
          try {
            const text = [article.title, article.content].filter(Boolean).join('\n\n');
            const receipt = await stageExtractedNames(db, { sourceIdentity: 'articles', sourceRecordId: article.id,
              sourceUrl: article.url ?? null, sourceClass: 'news', sourceSha256: sha256(text), text,
              pageStart: null, pageEnd: null, publishedAt: article.published_at }, llmOut.entities);
            discoveryStored += receipt.inserted + receipt.unchanged;
          } catch {
            discoveryFailed++;
            // Leave the article retryable when discovery storage is unavailable.
            continue;
          }
        }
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
    discovery_stored: discoveryStored,
    discovery_failed: discoveryFailed,
  });
}
