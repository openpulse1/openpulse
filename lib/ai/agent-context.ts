import type { SupabaseClient } from '@supabase/supabase-js';
import { createServiceClient } from '@/lib/supabase/server';
import { searchKnowledgeBase } from '@/lib/knowledge/search';
import type { AgentContext, AgentWatchlistEntity } from '@/types';

type RelatedEntity = { id?: string | null; name?: string | null } | null;

type WatchlistRow = {
  entity_id?: string | null;
  entities?: RelatedEntity | RelatedEntity[];
};

type ArticleRow = {
  id?: string | null;
  title?: string | null;
  source_name?: string | null;
  platform?: string | null;
  published_at?: string | null;
  created_at?: string | null;
  issue_categories?: unknown;
  dominant_themes?: unknown;
  entity_mentions?: unknown;
  url?: string | null;
};

type EntityMentionRow = {
  entity_id?: string | null;
  entity_name?: string | null;
  name?: string | null;
  sentiment_score?: number | null;
};

type AlertRuleRow = {
  id?: string | null;
  entity_id?: string | null;
};

type AlertEventRow = {
  entity_id?: string | null;
  condition_type?: string | null;
  actual_value?: number | null;
  threshold_value?: number | null;
  triggered_at?: string | null;
};

type NarrativeRow = {
  entity_id?: string | null;
  detected_at?: string | null;
  shift_type?: string | null;
  magnitude?: number | string | null;
  narrative_tag?: string | null;
  source_count?: number | null;
};

function getRelatedEntity(value: WatchlistRow['entities']): RelatedEntity {
  return Array.isArray(value) ? value[0] ?? null : value ?? null;
}

function getArticleTime(article: ArticleRow): string | null {
  return article.published_at ?? article.created_at ?? null;
}

function getArticleTimeMs(article: ArticleRow): number {
  const time = getArticleTime(article);
  return time ? Date.parse(time) || 0 : 0;
}

function dedupeSortArticles(rows: ArticleRow[], limit: number): ArticleRow[] {
  const byId = new Map<string, ArticleRow>();
  for (const row of rows) {
    const key = row.id ?? row.url ?? row.title ?? '';
    if (key && !byId.has(key)) {
      byId.set(key, row);
    }
  }

  return [...byId.values()]
    .sort((a, b) => getArticleTimeMs(b) - getArticleTimeMs(a))
    .slice(0, limit);
}

function getMentions(value: unknown): EntityMentionRow[] {
  return Array.isArray(value) ? value as EntityMentionRow[] : [];
}

function getCategory(article: ArticleRow): string | null {
  const categories = Array.isArray(article.issue_categories)
    ? article.issue_categories
    : Array.isArray(article.dominant_themes)
      ? article.dominant_themes
      : [];

  const text = categories
    .filter((c): c is string => typeof c === 'string' && c.length > 0)
    .slice(0, 3)
    .join(', ');

  return text || null;
}

function topSourcesForEntity(entityId: string, articles: ArticleRow[]): string[] {
  const counts = new Map<string, number>();
  for (const article of articles) {
    const mentions = getMentions(article.entity_mentions);
    if (!mentions.some((m) => m.entity_id === entityId)) continue;
    const source = article.source_name ?? 'Unknown';
    counts.set(source, (counts.get(source) ?? 0) + 1);
  }

  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([source]) => source);
}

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
  const now = Date.now();
  const oneDayAgo = new Date(now - 24 * 60 * 60 * 1000).toISOString();
  const twoDaysAgo = new Date(now - 48 * 60 * 60 * 1000).toISOString();
  const sevenDaysAgo = new Date(now - 7 * 24 * 60 * 60 * 1000).toISOString();

  const fallback: AgentContext = {
    client: { id: clientId, name: 'Client', plan: 'free' },
    client_memory: [],
    watchlist: [],
    recent_alerts: [],
    top_articles: [],
    recent_narratives: [],
    pipeline_stats: { total_articles: 0, articles_last_24h: 0, active_feeds: 0 },
    article_context_label: 'latest available articles',
    context_window_date: new Date().toISOString().split('T')[0],
    knowledge_chunks: [],
  };

  try {
    const supabase = _supabase ?? createServiceClient();
    if (!supabase) return fallback;

    const [clientRes, watchlistRes, memoryRes, statsRes, alertRulesRes] = await Promise.allSettled([
      supabase.from('clients').select('id, name, plan').eq('id', clientId).single(),
      supabase.from('client_watchlist').select('entity_id, entities(id, name)').eq('client_id', clientId).limit(20),
      supabase.from('client_memory').select('memory_key, memory_value').eq('client_id', clientId),
      supabase.from('articles').select('id', { count: 'exact', head: true }),
      supabase.from('alerts').select('id, entity_id').eq('client_id', clientId),
    ]);

    const client = clientRes.status === 'fulfilled' ? clientRes.value.data : null;
    const watchlistRaw = (watchlistRes.status === 'fulfilled' ? watchlistRes.value.data || [] : []) as WatchlistRow[];
    const memoryRows = memoryRes.status === 'fulfilled' ? memoryRes.value.data || [] : [];
    const total = statsRes.status === 'fulfilled' ? statsRes.value.count || 0 : 0;
    const alertRules = (alertRulesRes.status === 'fulfilled' ? alertRulesRes.value.data || [] : []) as AlertRuleRow[];

    const articleFields = 'id, title, source_name, platform, published_at, created_at, issue_categories, dominant_themes, entity_mentions, url';
    const [recentPublishedRes, recentCreatedRes] = await Promise.all([
      supabase
        .from('articles')
        .select(articleFields)
        .neq('platform', 'bluesky')
        .gte('published_at', twoDaysAgo)
        .order('published_at', { ascending: false, nullsFirst: false })
        .order('created_at', { ascending: false })
        .limit(50),
      supabase
        .from('articles')
        .select(articleFields)
        .neq('platform', 'bluesky')
        .is('published_at', null)
        .gte('created_at', twoDaysAgo)
        .order('created_at', { ascending: false })
        .limit(50),
    ]);

    let articleContextLabel = 'last 48 hours';
    let articles = dedupeSortArticles([
      ...((recentPublishedRes.data ?? []) as ArticleRow[]),
      ...((recentCreatedRes.data ?? []) as ArticleRow[]),
    ], 50);

    if (articles.length < 10) {
      const fallbackRes = await supabase
        .from('articles')
        .select(articleFields)
        .neq('platform', 'bluesky')
        .order('published_at', { ascending: false, nullsFirst: false })
        .order('created_at', { ascending: false })
        .limit(50);
      if (!fallbackRes.error && fallbackRes.data) {
        articles = dedupeSortArticles(fallbackRes.data as ArticleRow[], 50);
        articleContextLabel = 'latest available articles';
      }
    }
    console.log('[agent/context] recent article count', { count: articles.length, window: articleContextLabel });

    const entityNameById = new Map<string, string>();
    const watchlistEntityIds: string[] = [];
    for (const row of watchlistRaw) {
      const entity = getRelatedEntity(row.entities);
      const entityId = entity?.id ?? row.entity_id ?? '';
      if (!entityId) continue;
      watchlistEntityIds.push(entityId);
      if (entity?.name) {
        entityNameById.set(entityId, entity.name);
      }
    }

    const alertIds = alertRules
      .map((a) => a.id)
      .filter((id): id is string => Boolean(id));

    let alertEvents: AlertEventRow[] = [];
    if (alertIds.length > 0) {
      const alertEventsRes = await supabase
        .from('alert_events')
        .select('entity_id, condition_type, actual_value, threshold_value, triggered_at')
        .in('alert_id', alertIds)
        .gte('triggered_at', oneDayAgo)
        .order('triggered_at', { ascending: false })
        .limit(20);

      if (!alertEventsRes.error && alertEventsRes.data) {
        alertEvents = alertEventsRes.data as AlertEventRow[];
      }
    }
    console.log('[agent/context] recent alert count', { count: alertEvents.length });

    let narrativeQuery = supabase
      .from('narrative_shifts')
      .select('entity_id, detected_at, shift_type, magnitude, narrative_tag, source_count')
      .eq('is_active', true)
      .gte('detected_at', sevenDaysAgo)
      .order('detected_at', { ascending: false })
      .limit(20);

    if (watchlistEntityIds.length > 0) {
      narrativeQuery = narrativeQuery.in('entity_id', watchlistEntityIds);
    }

    const narrativeRes = await narrativeQuery;
    const narrativeRows = (!narrativeRes.error && narrativeRes.data ? narrativeRes.data : []) as NarrativeRow[];
    console.log('[agent/context] recent narrative count', { count: narrativeRows.length });

    const extraEntityIds = new Set<string>();
    for (const rule of alertRules) if (rule.entity_id) extraEntityIds.add(rule.entity_id);
    for (const event of alertEvents) if (event.entity_id) extraEntityIds.add(event.entity_id);
    for (const shift of narrativeRows) if (shift.entity_id) extraEntityIds.add(shift.entity_id);
    for (const article of articles) {
      for (const mention of getMentions(article.entity_mentions)) {
        if (mention.entity_id) extraEntityIds.add(mention.entity_id);
      }
    }

    const missingEntityIds = [...extraEntityIds].filter((id) => !entityNameById.has(id));
    if (missingEntityIds.length > 0) {
      const { data: entities } = await supabase
        .from('entities')
        .select('id, name')
        .in('id', missingEntityIds);
      for (const entity of (entities ?? []) as Array<{ id: string; name: string | null }>) {
        if (entity.name) {
          entityNameById.set(entity.id, entity.name);
        }
      }
    }

    const narrativesByEntity = new Map<string, string[]>();
    for (const shift of narrativeRows) {
      if (!shift.entity_id) continue;
      const label = shift.narrative_tag ?? shift.shift_type ?? 'narrative shift';
      const existing = narrativesByEntity.get(shift.entity_id) ?? [];
      narrativesByEntity.set(shift.entity_id, [...existing, label].slice(0, 5));
    }

    const watchlist: AgentWatchlistEntity[] = watchlistEntityIds.map((entityId) => ({
      entity_id: entityId,
      entity_name: entityNameById.get(entityId) ?? 'Unknown',
      weighted_score: 0,
      raw_score: 0,
      trend: 'stable' as const,
      active_narratives: narrativesByEntity.get(entityId) ?? [],
      top_sources: topSourcesForEntity(entityId, articles),
    }));

    const recent_alerts: AgentContext['recent_alerts'] = alertEvents.map((e) => ({
      entity_name: e.entity_id ? entityNameById.get(e.entity_id) ?? 'Unknown' : 'Unknown',
      condition_type: e.condition_type ?? 'unknown',
      actual_value: e.actual_value ?? 0,
      threshold_value: e.threshold_value ?? 0,
      triggered_at: e.triggered_at ?? '',
    }));

    const recent_narratives: AgentContext['recent_narratives'] = narrativeRows.map((shift) => ({
      entity_name: shift.entity_id ? entityNameById.get(shift.entity_id) ?? 'Unknown' : 'Unknown',
      shift_type: shift.shift_type ?? 'unknown',
      magnitude: Number(shift.magnitude ?? 0),
      narrative_tag: shift.narrative_tag ?? null,
      source_count: shift.source_count ?? 0,
      detected_at: shift.detected_at ?? '',
    }));

    const top_articles: AgentContext['top_articles'] = articles.map((a) => {
      const mentions = getMentions(a.entity_mentions);
      const entityNames = mentions
        .map((m) => {
          if (m.entity_id && entityNameById.has(m.entity_id)) return entityNameById.get(m.entity_id);
          return m.entity_name ?? m.name ?? null;
        })
        .filter(Boolean) as string[];
      const maxScore = mentions.length > 0
        ? Math.max(...mentions.map((m) => Math.abs(m.sentiment_score ?? 0)))
        : 0;

      return {
        title: (a.title || '').slice(0, 100),
        source: (a.source_name || 'Unknown').slice(0, 50),
        source_type: 'article' as const,
        platform: a.platform ?? null,
        published_at: a.published_at || null,
        created_at: a.created_at || null,
        category: getCategory(a),
        url: a.url ?? null,
        sentiment_score: isNaN(maxScore) ? 0 : maxScore,
        entity_names: entityNames,
      };
    });

    let knowledge_chunks: Array<{
      document_name: string;
      chunk_text: string;
      source_type?: string;
      section?: string;
    }> = [];
    try {
      const kbResults = await searchKnowledgeBase(userQuery ?? 'South Africa politics', 5);
      knowledge_chunks = kbResults.map((r) => ({
        document_name: r.source || 'Knowledge base',
        source_type: r.source_type,
        section: r.section,
        chunk_text: r.content.slice(0, 1200),
      }));
    } catch {
      knowledge_chunks = [];
    }
    console.log('[agent/context] knowledge chunk count', { count: knowledge_chunks.length });

    const articlesLast24h = articles.filter((a) => {
      const time = getArticleTime(a);
      return time ? Date.parse(time) >= Date.parse(oneDayAgo) : false;
    }).length;

    return {
      client: { id: clientId, name: client?.name || 'Client', plan: client?.plan || 'free' },
      client_memory: (memoryRows as Array<{ memory_key: string; memory_value: string }>),
      watchlist,
      recent_alerts,
      top_articles,
      recent_narratives,
      pipeline_stats: { total_articles: total, articles_last_24h: articlesLast24h, active_feeds: 0 },
      article_context_label: articleContextLabel,
      context_window_date: new Date().toISOString().split('T')[0],
      knowledge_chunks,
    };
  } catch (err) {
    console.error('[agent-context] buildAgentContext failed completely, using fallback:', err);
    return fallback;
  }
}
