import type { SupabaseClient } from '@supabase/supabase-js';
import { createHash } from 'crypto';
import Groq from 'groq-sdk';
import { Redis } from '@upstash/redis';
import { createServiceClient } from '@/lib/supabase/server';
import type {
  CooccurrenceResult,
  RelationshipClassification,
  RelationshipType,
  EntityRelationship,
  RelationshipMatrix,
  EntityMention,
} from '@/types';

const RELATIONSHIP_CACHE_TTL = 2 * 60 * 60; // 2 hours in seconds
const VALID_RELATIONSHIP_TYPES: RelationshipType[] = [
  'allied', 'opposed', 'neutral', 'attacking', 'defending',
  'compared', 'coalition', 'competitive',
];
const VALID_ROLES = ['actor', 'target', 'mentioned'] as const;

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

export async function classifyRelationship(
  entityAName: string,
  entityBName: string,
  articleText: string,
  overallSentiment: number,
  sourceId: string
): Promise<RelationshipClassification> {
  const cacheKey = relationshipCacheKey(sourceId, entityAName, entityBName);

  // Check Redis cache
  try {
    const redis = new Redis({
      url: process.env.UPSTASH_REDIS_REST_URL!,
      token: process.env.UPSTASH_REDIS_REST_TOKEN!,
    });
    const cached = await redis.get<RelationshipClassification>(`cooccur:${cacheKey}`);
    if (cached) return cached;
  } catch {
    // Cache miss or unavailable
  }

  const prompt = buildRelationshipPrompt(entityAName, entityBName, articleText, overallSentiment);

  // Try Claude first
  let result: RelationshipClassification | null = null;
  const anthropicKey = process.env.ANTHROPIC_API_KEY;
  if (anthropicKey) {
    try {
      const response = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': anthropicKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model: 'claude-sonnet-4-6',
          max_tokens: 256,
          temperature: 0.1,
          messages: [{ role: 'user', content: prompt }],
        }),
      });

      if (response.ok) {
        const data = await response.json() as {
          content?: Array<{ type: string; text?: string }>;
        };
        const raw = data.content?.[0]?.text?.trim();
        if (raw) {
          result = parseRelationshipResponse(raw);
        }
      }
    } catch {
      // Fall through to Groq
    }
  }

  // Fallback to Groq
  if (!result && process.env.GROQ_API_KEY) {
    try {
      const groq = new Groq({ apiKey: process.env.GROQ_API_KEY });
      const completion = await groq.chat.completions.create({
        model: 'llama-3.3-70b-versatile',
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.1,
        max_tokens: 256,
        response_format: { type: 'json_object' },
      });
      const raw = completion.choices[0]?.message?.content?.trim();
      if (raw) {
        result = parseRelationshipResponse(raw);
      }
    } catch {
      // Fall through to OpenRouter
    }
  }

  // Fallback to OpenRouter
  if (!result && process.env.OPENROUTER_API_KEY) {
    try {
      const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${process.env.OPENROUTER_API_KEY}`,
          'X-Title': 'OpenPulse',
        },
        body: JSON.stringify({
          model: 'meta-llama/llama-3.3-70b-instruct:free',
          messages: [{ role: 'user', content: prompt }],
          temperature: 0.1,
        }),
      });

      if (response.ok) {
        const data = await response.json();
        const raw = data.choices?.[0]?.message?.content?.trim();
        if (raw) {
          const cleaned = raw.replace(/^```(?:json)?\s*\n?/i, '').replace(/\n?```\s*$/i, '');
          result = parseRelationshipResponse(cleaned);
        }
      }
    } catch {
      // All providers failed
    }
  }

  // Fallback to heuristic
  if (!result) {
    result = heuristicClassification(overallSentiment);
  }

  // Cache the result
  try {
    const redis = new Redis({
      url: process.env.UPSTASH_REDIS_REST_URL!,
      token: process.env.UPSTASH_REDIS_REST_TOKEN!,
    });
    await redis.set(`cooccur:${cacheKey}`, result, { ex: RELATIONSHIP_CACHE_TTL });
  } catch {
    // Non-fatal
  }

  return result;
}

function buildRelationshipPrompt(
  entityAName: string,
  entityBName: string,
  articleText: string,
  overallSentiment: number
): string {
  return `Analyse the relationship between two South African entities in this article. Return only valid JSON. No markdown, no explanation.

Entity A: ${entityAName}
Entity B: ${entityBName}
Overall article sentiment: ${overallSentiment.toFixed(2)}

Article text (truncated):
${articleText.slice(0, 3000)}

Return a JSON object with this exact structure:
{
  "relationship_type": "allied|opposed|neutral|attacking|defending|compared|coalition|competitive",
  "entity_a_sentiment": number (-1.0 to 1.0),
  "entity_b_sentiment": number (-1.0 to 1.0),
  "entity_a_role": "actor|target|mentioned",
  "entity_b_role": "actor|target|mentioned",
  "confidence": number (0.0 to 1.0)
}

Rules:
- relationship_type: describes how A and B relate in this article
- "attacking": A is criticising/opposing B. "defending": A is supporting/protecting B
- "allied"/"coalition": acting together. "opposed"/"competitive": acting against each other
- "compared": article compares the two. "neutral": mentioned together without clear relationship
- entity_X_role: "actor" if taking action, "target" if receiving action, "mentioned" if just referenced
- sentiment: -1.0 = maximally negative, 0.0 = neutral, 1.0 = maximally positive`;
}

function parseRelationshipResponse(raw: string): RelationshipClassification | null {
  try {
    const cleaned = raw.replace(/^```(?:json)?\s*\n?/i, '').replace(/\n?```\s*$/i, '');
    const parsed = JSON.parse(cleaned);

    const relType = VALID_RELATIONSHIP_TYPES.includes(parsed.relationship_type)
      ? parsed.relationship_type
      : 'neutral';

    const roleA = VALID_ROLES.includes(parsed.entity_a_role) ? parsed.entity_a_role : 'mentioned';
    const roleB = VALID_ROLES.includes(parsed.entity_b_role) ? parsed.entity_b_role : 'mentioned';

    return {
      relationship_type: relType,
      entity_a_sentiment: Math.max(-1, Math.min(1, Number(parsed.entity_a_sentiment) || 0)),
      entity_b_sentiment: Math.max(-1, Math.min(1, Number(parsed.entity_b_sentiment) || 0)),
      entity_a_role: roleA,
      entity_b_role: roleB,
      confidence: Math.max(0, Math.min(1, Number(parsed.confidence) || 0.5)),
    };
  } catch {
    return null;
  }
}

function heuristicClassification(overallSentiment: number): RelationshipClassification {
  const relType: RelationshipType = overallSentiment < -0.3
    ? 'opposed'
    : overallSentiment > 0.3
      ? 'allied'
      : 'neutral';

  return {
    relationship_type: relType,
    entity_a_sentiment: overallSentiment,
    entity_b_sentiment: overallSentiment,
    entity_a_role: 'mentioned',
    entity_b_role: 'mentioned',
    confidence: 0.3,
  };
}

function relationshipCacheKey(sourceId: string, entityAName: string, entityBName: string): string {
  const content = `${sourceId}:${entityAName}:${entityBName}`;
  return createHash('md5').update(content).digest('hex');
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
  const { data: asA } = await db
    .from('entity_relationship_summary')
    .select('entity_b_id, co_occurrence_count, avg_relationship_sentiment, dominant_relationship_type, last_seen')
    .eq('entity_a_id', entityId)
    .gte('last_seen', since);

  const { data: asB } = await db
    .from('entity_relationship_summary')
    .select('entity_a_id, co_occurrence_count, avg_relationship_sentiment, dominant_relationship_type, last_seen')
    .eq('entity_b_id', entityId)
    .gte('last_seen', since);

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

  const { data: entities } = await db
    .from('entities')
    .select('id, name')
    .in('id', relatedIds);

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
