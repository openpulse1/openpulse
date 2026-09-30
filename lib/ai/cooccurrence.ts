import type { SupabaseClient } from '@supabase/supabase-js';
import { createServiceClient } from '@/lib/supabase/server';
import type {
  CooccurrenceResult,
  RelationshipClassification,
  RelationshipType,
  EntityRelationship,
  RelationshipMatrix,
  EntityMention,
} from '@/types';

// ============================================================
// Function 1: detectCooccurrences
// ============================================================

export async function detectCooccurrences(
  sourceId: string,
  articleText: string,
  entityMentions: EntityMention[],
  sourceType: string,
  supabase?: SupabaseClient
): Promise<CooccurrenceResult[]> {
  if (entityMentions.length < 2) return [];

  const db = supabase ?? createServiceClient();
  const results: CooccurrenceResult[] = [];

  // Build entity name lookup
  const entityIds = entityMentions.map((m) => m.entity_id);
  const { data: entities } = await db
    .from('entities')
    .select('id, name')
    .in('id', entityIds);

  const nameMap = new Map<string, string>();
  for (const e of entities ?? []) {
    nameMap.set(e.id, e.name);
  }

  // Build sentiment lookup from entity_mentions
  const sentimentMap = new Map<string, number>();
  for (const m of entityMentions) {
    sentimentMap.set(m.entity_id, m.sentiment_score);
  }

  // Calculate overall article sentiment (average of all entity sentiments)
  const articleSentiment = entityMentions.reduce((sum, m) => sum + m.sentiment_score, 0) / entityMentions.length;

  // Generate unique pairs with canonical ordering (a < b)
  const pairs: Array<[string, string]> = [];
  for (let i = 0; i < entityIds.length; i++) {
    for (let j = i + 1; j < entityIds.length; j++) {
      const [a, b] = entityIds[i] < entityIds[j]
        ? [entityIds[i], entityIds[j]]
        : [entityIds[j], entityIds[i]];
      pairs.push([a, b]);
    }
  }

  for (const [entityAId, entityBId] of pairs) {
    const entityAName = nameMap.get(entityAId) ?? 'Unknown';
    const entityBName = nameMap.get(entityBId) ?? 'Unknown';

    const classification = await classifyRelationship(
      entityAName,
      entityBName,
      articleText,
      articleSentiment,
      sourceId
    );

    // Store in entity_cooccurrences
    await db.from('entity_cooccurrences').insert({
      source_id: sourceId,
      source_type: sourceType,
      entity_a_id: entityAId,
      entity_b_id: entityBId,
      entity_a_role: classification.entity_a_role,
      entity_b_role: classification.entity_b_role,
      relationship_type: classification.relationship_type,
      article_sentiment: Math.round(articleSentiment * 100) / 100,
      entity_a_sentiment: Math.round((sentimentMap.get(entityAId) ?? 0) * 100) / 100,
      entity_b_sentiment: Math.round((sentimentMap.get(entityBId) ?? 0) * 100) / 100,
    });

    results.push({
      entity_a_id: entityAId,
      entity_b_id: entityBId,
      relationship_type: classification.relationship_type,
      entity_a_sentiment: sentimentMap.get(entityAId) ?? 0,
      entity_b_sentiment: sentimentMap.get(entityBId) ?? 0,
      entity_a_role: classification.entity_a_role,
      entity_b_role: classification.entity_b_role,
      confidence: classification.confidence,
    });

    // Update summary for this pair
    await updateRelationshipSummary(entityAId, entityBId, db);
  }

  return results;
}

// ============================================================
// Function 2: classifyRelationship
// ============================================================
// Deterministic: no LLM, no network. Co-occurrence is purely a pair count —
// we only write neutral/mentioned placeholders so the existing DB columns
// (which are NOT NULL) still accept the insert.

export async function classifyRelationship(
  _entityAName: string,
  _entityBName: string,
  _articleText: string,
  overallSentiment: number,
  _sourceId: string
): Promise<RelationshipClassification> {
  const relType: RelationshipType = 'neutral';
  return {
    relationship_type: relType,
    entity_a_sentiment: overallSentiment,
    entity_b_sentiment: overallSentiment,
    entity_a_role: 'mentioned',
    entity_b_role: 'mentioned',
    confidence: 1.0,
  };
}

// ============================================================
// Function 3: updateRelationshipSummary
// ============================================================

export async function updateRelationshipSummary(
  entityAId: string,
  entityBId: string,
  supabase?: SupabaseClient
): Promise<void> {
  const db = supabase ?? createServiceClient();

  // Ensure canonical ordering
  const [a, b] = entityAId < entityBId ? [entityAId, entityBId] : [entityBId, entityAId];

  // Aggregate from entity_cooccurrences
  const { data: rows } = await db
    .from('entity_cooccurrences')
    .select('relationship_type, entity_a_sentiment, entity_b_sentiment, detected_at')
    .eq('entity_a_id', a)
    .eq('entity_b_id', b);

  if (!rows || rows.length === 0) return;

  // Calculate aggregates
  const count = rows.length;
  const avgSentiment = rows.reduce(
    (sum, r) => sum + ((Number(r.entity_a_sentiment) + Number(r.entity_b_sentiment)) / 2),
    0
  ) / count;

  // Dominant relationship type (mode)
  const typeCounts = new Map<string, number>();
  for (const r of rows) {
    typeCounts.set(r.relationship_type, (typeCounts.get(r.relationship_type) ?? 0) + 1);
  }
  const dominantType = [...typeCounts.entries()]
    .sort((x, y) => y[1] - x[1])[0][0];

  // Time bounds
  const dates = rows.map((r) => new Date(r.detected_at).getTime());
  const firstSeen = new Date(Math.min(...dates)).toISOString();
  const lastSeen = new Date(Math.max(...dates)).toISOString();

  // Upsert
  const { data: existing } = await db
    .from('entity_relationship_summary')
    .select('entity_a_id')
    .eq('entity_a_id', a)
    .eq('entity_b_id', b)
    .single();

  if (existing) {
    await db
      .from('entity_relationship_summary')
      .update({
        co_occurrence_count: count,
        avg_relationship_sentiment: Math.round(avgSentiment * 100) / 100,
        dominant_relationship_type: dominantType,
        last_seen: lastSeen,
        first_seen: firstSeen,
      })
      .eq('entity_a_id', a)
      .eq('entity_b_id', b);
  } else {
    await db.from('entity_relationship_summary').insert({
      entity_a_id: a,
      entity_b_id: b,
      co_occurrence_count: count,
      avg_relationship_sentiment: Math.round(avgSentiment * 100) / 100,
      dominant_relationship_type: dominantType,
      last_seen: lastSeen,
      first_seen: firstSeen,
    });
  }
}

// ============================================================
// Function 4: getEntityRelationships
// ============================================================

export async function getEntityRelationships(
  entityId: string,
  days: number = 30,
  limit: number = 10,
  supabase?: SupabaseClient
): Promise<EntityRelationship[]> {
  const db = supabase ?? createServiceClient();
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();

  // Query where entity is in either position
  const { data: asA, error: asAError } = await db
    .from('entity_relationship_summary')
    .select('entity_b_id, co_occurrence_count, avg_relationship_sentiment, dominant_relationship_type, last_seen')
    .eq('entity_a_id', entityId)
    .gte('last_seen', since);
  if (asAError) throw asAError;

  const { data: asB, error: asBError } = await db
    .from('entity_relationship_summary')
    .select('entity_a_id, co_occurrence_count, avg_relationship_sentiment, dominant_relationship_type, last_seen')
    .eq('entity_b_id', entityId)
    .gte('last_seen', since);
  if (asBError) throw asBError;

  // Merge results
  const relationMap = new Map<string, {
    count: number;
    sentiment: number;
    relType: string;
    lastSeen: string;
  }>();

  for (const r of asA ?? []) {
    relationMap.set(r.entity_b_id, {
      count: r.co_occurrence_count,
      sentiment: Number(r.avg_relationship_sentiment),
      relType: r.dominant_relationship_type,
      lastSeen: r.last_seen,
    });
  }

  for (const r of asB ?? []) {
    const existing = relationMap.get(r.entity_a_id);
    if (existing) {
      existing.count += r.co_occurrence_count;
    } else {
      relationMap.set(r.entity_a_id, {
        count: r.co_occurrence_count,
        sentiment: Number(r.avg_relationship_sentiment),
        relType: r.dominant_relationship_type,
        lastSeen: r.last_seen,
      });
    }
  }

  // Get entity names
  const relatedIds = [...relationMap.keys()];
  if (relatedIds.length === 0) return [];

  const { data: entities, error: entitiesError } = await db
    .from('entities')
    .select('id, name')
    .in('id', relatedIds);
  if (entitiesError) throw entitiesError;

  const nameMap = new Map<string, string>();
  for (const e of entities ?? []) {
    nameMap.set(e.id, e.name);
  }

  // Sort by co_occurrence_count descending and limit
  return [...relationMap.entries()]
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, limit)
    .map(([id, data]) => ({
      entity_id: id,
      entity_name: nameMap.get(id) ?? 'Unknown',
      co_occurrence_count: data.count,
      avg_relationship_sentiment: data.sentiment,
      dominant_relationship_type: data.relType as RelationshipType,
      last_seen: data.lastSeen,
    }));
}

// ============================================================
// Function 5: getRelationshipMatrix
// ============================================================

export async function getRelationshipMatrix(
  entityIds: string[],
  supabase?: SupabaseClient
): Promise<RelationshipMatrix> {
  const db = supabase ?? createServiceClient();
  const n = entityIds.length;

  // Get entity names
  const { data: entities } = await db
    .from('entities')
    .select('id, name')
    .in('id', entityIds);

  const nameMap = new Map<string, string>();
  for (const e of entities ?? []) {
    nameMap.set(e.id, e.name);
  }

  // Initialize NxN matrices
  const scores: number[][] = Array.from({ length: n }, () => Array(n).fill(0));
  const relTypes: string[][] = Array.from({ length: n }, () => Array(n).fill('neutral'));

  // Set diagonal to 1.0 / 'self'
  for (let i = 0; i < n; i++) {
    scores[i][i] = 1.0;
    relTypes[i][i] = 'self';
  }

  // Build index lookup
  const indexMap = new Map<string, number>();
  for (let i = 0; i < n; i++) {
    indexMap.set(entityIds[i], i);
  }

  // Fetch all pairwise summaries
  const { data: summaries } = await db
    .from('entity_relationship_summary')
    .select('entity_a_id, entity_b_id, avg_relationship_sentiment, dominant_relationship_type')
    .in('entity_a_id', entityIds)
    .in('entity_b_id', entityIds);

  for (const s of summaries ?? []) {
    const i = indexMap.get(s.entity_a_id);
    const j = indexMap.get(s.entity_b_id);
    if (i !== undefined && j !== undefined) {
      const score = Number(s.avg_relationship_sentiment);
      scores[i][j] = score;
      scores[j][i] = score;
      relTypes[i][j] = s.dominant_relationship_type;
      relTypes[j][i] = s.dominant_relationship_type;
    }
  }

  return {
    entity_ids: entityIds,
    entity_names: entityIds.map((id) => nameMap.get(id) ?? 'Unknown'),
    scores,
    relationship_types: relTypes,
  };
}
