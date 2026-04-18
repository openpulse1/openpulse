import type { SupabaseClient } from '@supabase/supabase-js';
import { createServiceClient } from '@/lib/supabase/server';
import { searchKnowledgeBase } from '@/lib/knowledge/search';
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

export async function buildAgentContext(
  clientId: string,
  userQueryOrSupabase?: string | SupabaseClient,
  _supabase?: SupabaseClient
): Promise<AgentContext> {
  const userQuery = typeof userQueryOrSupabase === 'string' ? userQueryOrSupabase : undefined;

  const fallback: AgentContext = {
    client: { id: clientId, name: 'Client', plan: 'free' },
    client_memory: [],
    watchlist: [],
    recent_alerts: [],
    top_articles: [],
    pipeline_stats: { total_articles: 0, articles_last_24h: 0, active_feeds: 0 },
    context_window_date: new Date().toISOString().split('T')[0],
    knowledge_chunks: [],
  };

  try {
    const supabase = createServiceClient();
    if (!supabase) return fallback;

    // All queries fire in parallel — any individual failure is isolated
    const [clientRes, watchlistRes, articlesRes, alertEventsRes, memoryRes, statsRes] = await Promise.allSettled([
      supabase.from('clients').select('id, name, plan').eq('id', clientId).single(),
      supabase.from('client_watchlist').select('entity_id, entities(id, name)').eq('client_id', clientId).limit(20),
      // Feed agent all recent articles regardless of classification status (limit 50).
      // Excludes only Bluesky noise — LLM can reason over unclassified content too.
      supabase.from('articles').select('id, title, source_name, published_at, url, entity_mentions, platform').neq('platform', 'bluesky').order('published_at', { ascending: false }).limit(50),
      supabase.from('alert_events').select('entity_id, condition_type, actual_value, threshold_value, triggered_at').order('triggered_at', { ascending: false }).limit(20),
      supabase.from('client_memory').select('memory_key, memory_value').eq('client_id', clientId),
      supabase.from('articles').select('id', { count: 'exact', head: true }),
    ]);

    const client = clientRes.status === 'fulfilled' ? clientRes.value.data : null;
    const watchlistRaw = watchlistRes.status === 'fulfilled' ? watchlistRes.value.data || [] : [];
    const articles = articlesRes.status === 'fulfilled' ? articlesRes.value.data || [] : [];
    const alertEvents = alertEventsRes.status === 'fulfilled' ? alertEventsRes.value.data || [] : [];
    const memoryRows = memoryRes.status === 'fulfilled' ? memoryRes.value.data || [] : [];
    const total = statsRes.status === 'fulfilled' ? statsRes.value.count || 0 : 0;

    const watchlist: AgentWatchlistEntity[] = watchlistRaw.map((w: any) => ({
      entity_id: w.entities?.id || w.entity_id || '',
      entity_name: w.entities?.name || 'Unknown',
      weighted_score: 0,
      raw_score: 0,
      trend: 'stable' as const,
      active_narratives: [],
      top_sources: [],
    }));

    const recent_alerts: AgentContext['recent_alerts'] = alertEvents.map((e: any) => ({
      entity_name: watchlist.find((w) => w.entity_id === e.entity_id)?.entity_name ?? 'Unknown',
      condition_type: e.condition_type ?? 'unknown',
      actual_value: e.actual_value ?? 0,
      threshold_value: e.threshold_value ?? 0,
      triggered_at: e.triggered_at ?? '',
    }));

    const top_articles: AgentContext['top_articles'] = articles.map((a: any) => {
      const mentions = Array.isArray(a.entity_mentions) ? a.entity_mentions : [];
      const entityNames = mentions
        .map((m: any) => watchlist.find((w) => w.entity_id === m.entity_id)?.entity_name)
        .filter(Boolean) as string[];
      const maxScore = mentions.length > 0
        ? Math.max(...mentions.map((m: any) => Math.abs(m.sentiment_score ?? 0)))
        : 0;

      return {
        title: (a.title || '').slice(0, 100),
        source: (a.source_name || 'Unknown').slice(0, 50),
        source_type: 'article' as const,
        published_at: a.published_at || null,
        sentiment_score: isNaN(maxScore) ? 0 : maxScore,
        entity_names: entityNames,
      };
    });

    let knowledge_chunks: Array<{ document_name: string; chunk_text: string }> = [];
    try {
      const kbResults = await searchKnowledgeBase(userQuery ?? 'South Africa politics', 5);
      knowledge_chunks = kbResults.map((r) => ({
        document_name: r.source,
        chunk_text: r.content,
      }));
    } catch {
      knowledge_chunks = [];
    }

    return {
      client: { id: clientId, name: client?.name || 'Client', plan: client?.plan || 'free' },
      client_memory: (memoryRows as Array<{ memory_key: string; memory_value: string }>),
      watchlist,
      recent_alerts,
      top_articles,
      pipeline_stats: { total_articles: total, articles_last_24h: 0, active_feeds: 0 },
      context_window_date: new Date().toISOString().split('T')[0],
      knowledge_chunks,
    };
  } catch (err) {
    console.error('[agent-context] buildAgentContext failed completely, using fallback:', err);
    return fallback;
  }
}
