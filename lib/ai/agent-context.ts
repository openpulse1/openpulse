import type { SupabaseClient } from '@supabase/supabase-js';
import { Redis } from '@upstash/redis';
import { createServiceClient } from '@/lib/supabase/server';
import { getWeightedSentiment } from '@/lib/ai/sentiment';
import type { AgentContext, AgentWatchlistEntity } from '@/types';

// ============================================================
// SESSION & MEMORY FUNCTIONS
// ============================================================

export async function loadClientMemory(
  clientId: string,
  supabase: SupabaseClient
): Promise<string> {
  try {
    const { data: prefs } = await supabase
      .from('client_preferences')
      .select('watched_entity_ids, frequently_queried_topics, preferred_entities')
      .eq('client_id', clientId)
      .single();

    if (!prefs) return '';

    const lines: string[] = [];

    if (prefs.preferred_entities?.length > 0) {
      lines.push(`Client focus entities: ${prefs.preferred_entities.join(', ')}`);
    }

    if (prefs.frequently_queried_topics?.length > 0) {
      lines.push(`Frequently asked about: ${prefs.frequently_queried_topics.join(', ')}`);
    }

    return lines.length > 0
      ? `\n\nCLIENT INTELLIGENCE PROFILE:\n${lines.join('\n')}`
      : '';
  } catch {
    return '';
  }
}

export async function loadSessionHistory(
  clientId: string,
  sessionId: string,
  supabase: SupabaseClient
): Promise<Array<{ role: string; content: string }>> {
  try {
    const { data } = await supabase
      .from('agent_sessions')
      .select('messages')
      .eq('client_id', clientId)
      .eq('session_id', sessionId)
      .single();

    return data?.messages || [];
  } catch {
    return [];
  }
}

export async function saveAgentSession(
  clientId: string,
  sessionId: string,
  messages: Array<{ role: string; content: string }>,
  supabase: SupabaseClient
): Promise<void> {
  try {
    const recentMessages = messages.slice(-10);
    await supabase
      .from('agent_sessions')
      .upsert({
        client_id: clientId,
        session_id: sessionId,
        messages: recentMessages,
        updated_at: new Date().toISOString(),
      }, { onConflict: 'client_id,session_id' });
  } catch (err) {
    console.error('Failed to save session:', err);
  }
}

export async function updateClientPreferences(
  clientId: string,
  query: string,
  entitiesReferenced: string[],
  supabase: SupabaseClient
): Promise<void> {
  try {
    const { data: existing } = await supabase
      .from('client_preferences')
      .select('*')
      .eq('client_id', clientId)
      .single();

    const topics: string[] = existing?.frequently_queried_topics || [];
    const entities: string[] = existing?.preferred_entities || [];

    // Add new entities if not already tracked
    const updatedEntities = [...new Set([...entities, ...entitiesReferenced])].slice(0, 20);

    // Extract topic from query (simple keyword extraction)
    const queryWords = query.toLowerCase().split(' ');
    const topicKeywords = ['sentiment', 'narrative', 'coalition', 'election',
      'corruption', 'policy', 'leadership', 'protest', 'budget'];
    const detectedTopics = topicKeywords.filter((k) => queryWords.includes(k));
    const updatedTopics = [...new Set([...topics, ...detectedTopics])].slice(0, 10);

    await supabase
      .from('client_preferences')
      .upsert({
        client_id: clientId,
        preferred_entities: updatedEntities,
        frequently_queried_topics: updatedTopics,
        updated_at: new Date().toISOString(),
      }, { onConflict: 'client_id' });
  } catch (err) {
    console.error('Failed to update preferences:', err);
  }
}

const CONTEXT_CACHE_TTL = 15 * 60; // 15 minutes

export async function buildAgentContext(
  clientId: string,
  supabase?: SupabaseClient
): Promise<AgentContext> {
  // Check Redis cache
  try {
    const redis = new Redis({
      url: process.env.UPSTASH_REDIS_REST_URL!,
      token: process.env.UPSTASH_REDIS_REST_TOKEN!,
    });
    const cached = await redis.get<AgentContext>(`agent:context:${clientId}`);
    if (cached) return cached;
  } catch {
    // Cache miss or unavailable
  }

  const db = supabase ?? createServiceClient();

  // Load client record
  const { data: client } = await db
    .from('clients')
    .select('id, name, plan')
    .eq('id', clientId)
    .single();

  if (!client) {
    throw new Error('Client not found');
  }

  // Load client memory
  const { data: memoryRows } = await db
    .from('client_memory')
    .select('memory_key, memory_value')
    .eq('client_id', clientId);

  const client_memory = (memoryRows ?? []) as Array<{ memory_key: string; memory_value: string }>;

  // Load watched entities from alerts table
  const { data: alertRows } = await db
    .from('alerts')
    .select('entity_id')
    .eq('client_id', clientId)
    .eq('is_active', true);

  const entityIds = [...new Set((alertRows ?? []).map((a) => a.entity_id))];

  // Load entity details
  const watchlist: AgentWatchlistEntity[] = [];

  for (const entityId of entityIds) {
    const { data: entity } = await db
      .from('entities')
      .select('id, name')
      .eq('id', entityId)
      .single();

    if (!entity) continue;

    // Get weighted sentiment (7 days)
    const sentiment = await getWeightedSentiment(entityId, 7);

    // Get previous period for trend calculation
    const prevSentiment = await getWeightedSentiment(entityId, 14);

    let trend: 'rising' | 'falling' | 'stable' = 'stable';
    if (sentiment.sample_count > 0 && prevSentiment.sample_count > 0) {
      const delta = sentiment.weighted_score - prevSentiment.weighted_score;
      if (delta > 0.1) trend = 'rising';
      else if (delta < -0.1) trend = 'falling';
    }

    // Get active narrative shifts
    const { data: shifts } = await db
      .from('narrative_shifts')
      .select('narrative_tag, shift_type, magnitude')
      .eq('entity_id', entityId)
      .eq('is_active', true);

    const active_narratives = (shifts ?? []).map(
      (s) => `${s.narrative_tag ?? s.shift_type} (${s.magnitude > 0 ? '+' : ''}${s.magnitude}σ)`
    );

    watchlist.push({
      entity_id: entityId,
      entity_name: entity.name,
      weighted_score: Math.round(sentiment.weighted_score * 100) / 100,
      raw_score: Math.round(sentiment.raw_score * 100) / 100,
      trend,
      active_narratives,
      top_sources: sentiment.top_sources,
    });
  }

  // Recent alert events (7 days)
  const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  const clientAlertIds = (alertRows ?? []).map((a) => a.entity_id);

  const { data: alertEvents } = await db
    .from('alert_events')
    .select('entity_id, condition_type, actual_value, threshold_value, triggered_at')
    .gte('triggered_at', sevenDaysAgo)
    .order('triggered_at', { ascending: false })
    .limit(20);

  // Enrich with entity names
  const recent_alerts = (alertEvents ?? []).map((e) => {
    const watched = watchlist.find((w) => w.entity_id === e.entity_id);
    return {
      entity_name: watched?.entity_name ?? 'Unknown',
      condition_type: e.condition_type,
      actual_value: e.actual_value,
      threshold_value: e.threshold_value,
      triggered_at: e.triggered_at,
    };
  });

  // Top 10 articles by ABS(sentiment_score) last 48h
  const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
  const { data: articleRows } = await db
    .from('articles')
    .select('title, source_name, published_at, entity_mentions')
    .gte('created_at', twoDaysAgo)
    .eq('classifier_stage', 'llm')
    .order('created_at', { ascending: false })
    .limit(50);

  const top_articles = (articleRows ?? [])
    .map((a) => {
      const mentions = (a.entity_mentions ?? []) as Array<{ entity_id: string; sentiment_score: number }>;
      const maxScore = mentions.length > 0
        ? Math.max(...mentions.map((m) => Math.abs(m.sentiment_score)))
        : 0;
      const entityNames = mentions
        .map((m) => watchlist.find((w) => w.entity_id === m.entity_id)?.entity_name)
        .filter(Boolean) as string[];

      return {
        title: (a.title ?? '').slice(0, 100),
        source: (a.source_name ?? 'Unknown').slice(0, 50),
        source_type: 'article' as const,
        published_at: a.published_at,
        sentiment_score: maxScore,
        entity_names: entityNames,
      };
    })
    .sort((a, b) => b.sentiment_score - a.sentiment_score)
    .slice(0, 5);

  // Pipeline stats
  const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const { count: totalArticles } = await db
    .from('articles')
    .select('id', { count: 'exact', head: true });

  const { count: articles24h } = await db
    .from('articles')
    .select('id', { count: 'exact', head: true })
    .gte('created_at', oneDayAgo);

  const { count: activeFeeds } = await db
    .from('rss_feeds')
    .select('id', { count: 'exact', head: true })
    .eq('active', true);

  const context: AgentContext = {
    client: { id: client.id, name: client.name, plan: client.plan },
    client_memory,
    watchlist,
    recent_alerts,
    top_articles,
    pipeline_stats: {
      total_articles: totalArticles ?? 0,
      articles_last_24h: articles24h ?? 0,
      active_feeds: activeFeeds ?? 0,
    },
    context_window_date: new Date().toISOString().split('T')[0],
  };

  // Cache the context
  try {
    const redis = new Redis({
      url: process.env.UPSTASH_REDIS_REST_URL!,
      token: process.env.UPSTASH_REDIS_REST_TOKEN!,
    });
    await redis.set(`agent:context:${clientId}`, context, { ex: CONTEXT_CACHE_TTL });
  } catch {
    // Non-fatal
  }

  return context;
}
