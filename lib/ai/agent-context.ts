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
    try {
      const { data: entity } = await db
        .from('entities')
        .select('id, name')
        .eq('id', entityId)
        .single();

      if (!entity) continue;

      // Get weighted sentiment (7 days) — safe defaults if query fails
      let sentiment = { weighted_score: 0, raw_score: 0, sample_count: 0, top_sources: [] as string[] };
      try {
        sentiment = await getWeightedSentiment(entityId, 7);
      } catch (err) {
        console.error(`[agent-context] getWeightedSentiment(${entityId}, 7) failed:`, err);
      }

      // Get previous period for trend calculation
      let prevSentiment = { weighted_score: 0, raw_score: 0, sample_count: 0, top_sources: [] as string[] };
      try {
        prevSentiment = await getWeightedSentiment(entityId, 14);
      } catch (err) {
        console.error(`[agent-context] getWeightedSentiment(${entityId}, 14) failed:`, err);
      }

      let trend: 'rising' | 'falling' | 'stable' = 'stable';
      const curScore = sentiment.weighted_score ?? 0;
      const prevScore = prevSentiment.weighted_score ?? 0;
      if ((sentiment.sample_count ?? 0) > 0 && (prevSentiment.sample_count ?? 0) > 0) {
        const delta = curScore - prevScore;
        if (delta > 0.1) trend = 'rising';
        else if (delta < -0.1) trend = 'falling';
      }

      // Get active narrative shifts
      let active_narratives: string[] = [];
      try {
        const { data: shifts } = await db
          .from('narrative_shifts')
          .select('narrative_tag, shift_type, magnitude')
          .eq('entity_id', entityId)
          .eq('is_active', true);

        active_narratives = (shifts ?? []).map(
          (s) => `${s.narrative_tag ?? s.shift_type ?? 'unknown'} (${(s.magnitude ?? 0) > 0 ? '+' : ''}${s.magnitude ?? 0}σ)`
        );
      } catch (err) {
        console.error(`[agent-context] narrative_shifts query failed for ${entityId}:`, err);
      }

      watchlist.push({
        entity_id: entityId,
        entity_name: entity.name ?? 'Unknown',
        weighted_score: Math.round((sentiment.weighted_score ?? 0) * 100) / 100,
        raw_score: Math.round((sentiment.raw_score ?? 0) * 100) / 100,
        trend,
        active_narratives,
        top_sources: (sentiment.top_sources || []),
      });
    } catch (err) {
      console.error(`[agent-context] Failed to build watchlist entry for entity ${entityId}:`, err);
      // Skip this entity, continue with the rest
    }
  }

  // Recent alert events (7 days)
  let recent_alerts: AgentContext['recent_alerts'] = [];
  try {
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();

    const { data: alertEvents } = await db
      .from('alert_events')
      .select('entity_id, condition_type, actual_value, threshold_value, triggered_at')
      .gte('triggered_at', sevenDaysAgo)
      .order('triggered_at', { ascending: false })
      .limit(20);

    recent_alerts = (alertEvents ?? []).map((e) => {
      const watched = watchlist.find((w) => w.entity_id === e.entity_id);
      return {
        entity_name: watched?.entity_name ?? 'Unknown',
        condition_type: e.condition_type ?? 'unknown',
        actual_value: e.actual_value ?? 0,
        threshold_value: e.threshold_value ?? 0,
        triggered_at: e.triggered_at ?? '',
      };
    });
  } catch (err) {
    console.error('[agent-context] alert_events query failed:', err);
  }

  // Top 5 articles by ABS(sentiment_score) last 48h
  let top_articles: AgentContext['top_articles'] = [];
  try {
    const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
    const { data: articleRows } = await db
      .from('articles')
      .select('title, source_name, published_at, entity_mentions')
      .gte('created_at', twoDaysAgo)
      .eq('classifier_stage', 'llm')
      .order('created_at', { ascending: false })
      .limit(50);

    top_articles = (articleRows ?? [])
      .map((a) => {
        const mentions = (Array.isArray(a.entity_mentions) ? a.entity_mentions : []) as Array<{ entity_id: string; sentiment_score: number }>;
        const maxScore = mentions.length > 0
          ? Math.max(...mentions.map((m) => Math.abs(m.sentiment_score ?? 0)))
          : 0;
        const entityNames = mentions
          .map((m) => watchlist.find((w) => w.entity_id === m.entity_id)?.entity_name)
          .filter(Boolean) as string[];

        return {
          title: ((a.title as string) ?? '').slice(0, 100),
          source: ((a.source_name as string) ?? 'Unknown').slice(0, 50),
          source_type: 'article' as const,
          published_at: (a.published_at as string | null) ?? null,
          sentiment_score: isNaN(maxScore) ? 0 : maxScore,
          entity_names: entityNames,
        };
      })
      .sort((a, b) => b.sentiment_score - a.sentiment_score)
      .slice(0, 5);
  } catch (err) {
    console.error('[agent-context] articles query failed:', err);
  }

  // Pipeline stats
  let totalArticles = 0;
  let articles24h = 0;
  let activeFeeds = 0;
  try {
    const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const { count: c1 } = await db
      .from('articles')
      .select('id', { count: 'exact', head: true });
    totalArticles = c1 ?? 0;

    const { count: c2 } = await db
      .from('articles')
      .select('id', { count: 'exact', head: true })
      .gte('created_at', oneDayAgo);
    articles24h = c2 ?? 0;

    const { count: c3 } = await db
      .from('rss_feeds')
      .select('id', { count: 'exact', head: true })
      .eq('active', true);
    activeFeeds = c3 ?? 0;
  } catch (err) {
    console.error('[agent-context] pipeline stats query failed:', err);
  }

  const context: AgentContext = {
    client: { id: client.id, name: client.name ?? 'Unknown', plan: client.plan ?? 'free' },
    client_memory,
    watchlist,
    recent_alerts,
    top_articles,
    pipeline_stats: {
      total_articles: totalArticles,
      articles_last_24h: articles24h,
      active_feeds: activeFeeds,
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
