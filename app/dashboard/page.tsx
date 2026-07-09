'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { cleanNarrativeLabel } from '@/lib/utils/narratives';

interface WatchlistEntity {
  entity_id: string;
  entity_name: string;
  current_score: number | null;
  trend: 'rising' | 'falling' | 'stable';
  article_count_7d?: number;
  article_count_30d?: number;
  volume_trend?: 'rising' | 'falling' | 'stable';
}

interface Article {
  id: string;
  title: string;
  url: string | null;
  source_name: string;
  published_at: string | null;
  created_at?: string | null;
  platform?: string | null;
  entity_mentions?: Array<{ entity_id?: string; entity_name?: string; name?: string; sentiment_score?: number | null }>;
  sentiment_score: number;
  signal_type: string;
  body_preview: string;
  tags: string[];
  thumbnail_url?: string | null;
  metadata?: Record<string, unknown> | null;
}

interface DashboardMetrics {
  articles_24h: number;
  articles_7d: number;
  active_shifts: number;
  youtube_videos_24h: number;
  active_feed_count: number;
}

interface AlertEvent {
  id: string;
  severity: string;
  entity_name: string;
  condition_type: string;
  description: string;
  triggered_at: string;
}

interface EmergingEntity {
  entity_id: string;
  name: string;
  type: string;
  mention_count: number;
  source_count: number;
  latest_seen_at: string | null;
  reason: string;
  evidence: Array<{ id: string; title: string; source_name: string; published_at: string | null; created_at: string | null }>;
}

interface EmergingTopic {
  topic: string;
  label: string;
  article_count: number;
  source_count: number;
  latest_seen_at: string | null;
  reason: string;
}

interface NarrativeShift {
  id: string;
  entity_name: string;
  shift_type: string | null;
  magnitude: number;
  detected_at: string | null;
  narrative_tag: string | null;
  source_count: number;
  is_watchlist?: boolean;
  why_this_matters?: string;
}

type WhatChangedSignalType = 'Watchlist' | 'Narrative' | 'Emerging' | 'YouTube' | 'Evidence' | 'Alert';

interface WhatChangedItem {
  id: string;
  signalType: WhatChangedSignalType;
  title: string;
  reason: string;
  entityTopic?: string;
  time?: string | null;
  sourceCount?: number;
  mentionCount?: number;
  articleCount?: number;
  articleId?: string;
  severity?: string;
  score?: number;
  emergingEntity?: EmergingEntity;
  prompt: string;
}

const YOUTUBE_PAGE_SIZE = 20;

function volumeLabel(count7d: number | undefined): string {
  const n = count7d ?? 0;
  if (n >= 20) return 'HIGH VOLUME';
  if (n >= 5) return 'NORMAL';
  if (n > 0) return 'LOW COVERAGE';
  return 'NO COVERAGE';
}

function formatScore(score: number | null): string {
  if (score === null) return '—';
  const sign = score > 0 ? '+' : '';
  return `${sign}${score.toFixed(2)}`;
}

function scoreColor(score: number | null): string {
  if (score === null) return 'var(--op-text-label)';
  if (score > 0.1) return 'var(--op-positive)';
  if (score < -0.1) return 'var(--op-negative)';
  return 'var(--op-text-label)';
}

function signalBarClass(score: number | undefined): string {
  if (typeof score !== 'number' || Math.abs(score) <= 0.6) return '';
  return score < 0 ? ' op-bar-neg' : ' op-bar-pos';
}

function timeAgo(dateStr: string | null | undefined): string {
  if (!dateStr) return 'time unknown';
  const diff = Date.now() - new Date(dateStr).getTime();
  const mins = Math.max(0, Math.floor(diff / 60_000));
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

function agentPromptHref(prompt: string, articleId?: string): string {
  const params = new URLSearchParams({ prompt });
  if (articleId) params.set('articleId', articleId);
  return `/dashboard/agent?${params.toString()}`;
}

function severityLabel(sev: string): string {
  if (sev === 'high' || sev === 'critical') return 'CRITICAL';
  if (sev === 'medium') return 'WARNING';
  return 'INFO';
}

function classifySignal(score: number): string {
  if (score > 0.5) return 'BULLISH SENTIMENT';
  if (score > 0) return 'INFORMATION';
  if (score > -0.3) return 'NEUTRAL';
  if (score > -0.6) return 'CAUTIONARY SIGNAL';
  return 'CRITICAL ALERT';
}

function narrativeTitle(narrative: NarrativeShift): string {
  return cleanNarrativeLabel(narrative.narrative_tag ?? narrative.shift_type ?? 'Narrative shift');
}

function mapArticles(data: Record<string, unknown>[]): Article[] {
  return data.map((a) => {
    const mentions = Array.isArray(a.entity_mentions) ? a.entity_mentions as Array<{ sentiment_score: number }> : [];
    const avg = mentions.length > 0
      ? mentions.reduce((sum, m) => sum + (m.sentiment_score || 0), 0) / mentions.length
      : 0;
    return {
      id: a.id as string,
      title: (a.title as string) || '',
      url: (a.url as string) || null,
      source_name: (a.source_name as string) || 'Unknown',
      published_at: typeof a.published_at === 'string' ? a.published_at : null,
      created_at: typeof a.created_at === 'string' ? a.created_at : null,
      platform: typeof a.platform === 'string' ? a.platform : null,
      entity_mentions: Array.isArray(a.entity_mentions) ? a.entity_mentions as Article['entity_mentions'] : [],
      sentiment_score: Math.round(avg * 100) / 100,
      signal_type: classifySignal(avg),
      body_preview: '',
      tags: [] as string[],
    };
  });
}

function mapYoutubeArticles(data: Record<string, unknown>[]): Article[] {
  return data.map((a) => {
    const meta = (a.metadata as Record<string, unknown>) || {};
    return {
      id: a.id as string,
      title: (a.title as string) || '',
      url: (a.url as string) || null,
      source_name: (a.source_name as string) || 'YouTube',
      published_at: typeof a.published_at === 'string' ? a.published_at : null,
      created_at: typeof a.created_at === 'string' ? a.created_at : null,
      platform: typeof a.platform === 'string' ? a.platform : 'youtube',
      entity_mentions: Array.isArray(a.entity_mentions) ? a.entity_mentions as Article['entity_mentions'] : [],
      sentiment_score: 0,
      signal_type: 'VIDEO EVIDENCE',
      body_preview: '',
      tags: [] as string[],
      thumbnail_url: (a.thumbnail_url as string) || null,
      metadata: meta,
    };
  });
}

function metaLine(parts: Array<string | null | undefined>): string {
  return parts.filter(Boolean).join(' · ');
}

function InboxRow({
  item,
  addingSignalId,
  onAddEntity,
}: {
  item: WhatChangedItem;
  addingSignalId: string | null;
  onAddEntity: (entity: EmergingEntity) => void;
}) {
  const meta = metaLine([
    item.signalType.toUpperCase(),
    item.entityTopic,
    item.time ? timeAgo(item.time) : null,
    typeof item.sourceCount === 'number' ? `${item.sourceCount} SOURCES` : null,
    typeof item.mentionCount === 'number' ? `${item.mentionCount} MENTIONS` : null,
    typeof item.articleCount === 'number' ? `${item.articleCount} ARTICLES` : null,
  ]);

  return (
    <div className={`op-signal-row${signalBarClass(item.score)}`}>
      <div style={{ minWidth: 0 }}>
        <div className="op-signal-meta">{meta}</div>
        <div className="op-signal-headline">{item.title}</div>
      </div>
      <div className="op-signal-side">
        {typeof item.score === 'number' && (
          <span className="op-score" style={{ color: scoreColor(item.score) }}>
            {formatScore(item.score)}
          </span>
        )}
        {item.emergingEntity && (
          <button
            onClick={() => onAddEntity(item.emergingEntity as EmergingEntity)}
            disabled={addingSignalId === item.emergingEntity.entity_id}
            className="op-add-btn"
          >
            {addingSignalId === item.emergingEntity.entity_id ? 'adding…' : 'Add to Watchlist'}
          </button>
        )}
        <Link href={agentPromptHref(item.prompt, item.articleId)} className="op-ask-pulse">
          Ask Pulse →
        </Link>
      </div>
    </div>
  );
}

function EvidenceRow({ article }: { article: Article }) {
  const meta = metaLine([
    article.source_name,
    timeAgo(article.published_at),
    article.signal_type,
  ]);

  return (
    <div className={`op-signal-row${signalBarClass(article.sentiment_score)}`}>
      <div style={{ minWidth: 0 }}>
        <div className="op-signal-meta">{meta}</div>
        <div className="op-signal-headline">
          {article.url ? (
            <a href={article.url} target="_blank" rel="noopener noreferrer">
              {article.title}
            </a>
          ) : (
            article.title
          )}
        </div>
      </div>
      <div className="op-signal-side">
        <span className="op-score" style={{ color: scoreColor(article.sentiment_score) }}>
          {formatScore(article.sentiment_score)}
        </span>
        <Link
          href={agentPromptHref(`Summarise the latest evidence around ${article.title} using OpenPulse context.`, article.id)}
          className="op-ask-pulse"
        >
          Ask Pulse →
        </Link>
      </div>
    </div>
  );
}

export default function CommandCenter() {
  const [watchlist, setWatchlist] = useState<WatchlistEntity[]>([]);
  const [articles, setArticles] = useState<Article[]>([]);
  const [alerts, setAlerts] = useState<AlertEvent[]>([]);
  const [watchlistLoading, setWatchlistLoading] = useState(true);
  const [articlesLoading, setArticlesLoading] = useState(true);
  const [watchlistError, setWatchlistError] = useState<string | null>(null);
  const [articlesError, setArticlesError] = useState<string | null>(null);
  const [articlesPage, setArticlesPage] = useState(1);
  const [hasMoreArticles, setHasMoreArticles] = useState(true);
  const [loadingMoreArticles, setLoadingMoreArticles] = useState(false);
  const [ytVideos, setYtVideos] = useState<Article[]>([]);
  const [metrics, setMetrics] = useState<DashboardMetrics | null>(null);
  const [emergingEntities, setEmergingEntities] = useState<EmergingEntity[]>([]);
  const [emergingTopics, setEmergingTopics] = useState<EmergingTopic[]>([]);
  const [emergingLoading, setEmergingLoading] = useState(true);
  const [emergingError, setEmergingError] = useState<string | null>(null);
  const [addingSignalId, setAddingSignalId] = useState<string | null>(null);
  const [narratives, setNarratives] = useState<NarrativeShift[]>([]);
  const [narrativesLoading, setNarrativesLoading] = useState(true);
  const commandScrollRef = useRef<HTMLDivElement | null>(null);

  const loadWatchlist = async (): Promise<string[]> => {
    setWatchlistLoading(true);
    setWatchlistError(null);
    try {
      const res = await fetch('/api/dashboard/watchlist');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const wl = data.watchlist ?? [];
      setWatchlist(wl);
      setWatchlistLoading(false);
      return wl.map((e: WatchlistEntity) => e.entity_id).filter(Boolean);
    } catch (err) {
      console.error('Watchlist fetch failed:', err);
      setWatchlistError('Failed to load watchlist. Refresh to retry.');
      setWatchlistLoading(false);
      return [];
    }
  };

  const loadArticles = async () => {
    setArticlesLoading(true);
    setArticlesError(null);
    try {
      const res = await fetch('/api/dashboard/articles?page=1&platforms=rss');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const { articles: data, hasMore } = await res.json();
      setArticles(mapArticles(data || []));
      setHasMoreArticles(hasMore);
      setArticlesPage(1);
    } catch (err) {
      console.error('Articles fetch error:', err);
      setArticlesError('Failed to load. Refresh to retry.');
    }
    setArticlesLoading(false);
  };

  const loadMoreArticles = async () => {
    if (loadingMoreArticles || !hasMoreArticles) return;
    setLoadingMoreArticles(true);
    try {
      const nextPage = articlesPage + 1;
      const res = await fetch(`/api/dashboard/articles?page=${nextPage}&platforms=rss`);
      const { articles: more, hasMore } = await res.json();
      const moreArr = more || [];
      setArticles((prev) => [...prev, ...mapArticles(moreArr)]);
      setHasMoreArticles(moreArr.length < 20 ? false : hasMore);
      setArticlesPage(nextPage);
    } catch (err) {
      console.error('Load more articles error:', err);
    }
    setLoadingMoreArticles(false);
  };

  const loadMetrics = async () => {
    try {
      const res = await fetch('/api/dashboard/status');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      setMetrics({
        articles_24h: data.articles_24h ?? 0,
        articles_7d: data.articles_7d ?? 0,
        active_shifts: data.active_shifts ?? 0,
        youtube_videos_24h: data.youtube_videos_24h ?? 0,
        active_feed_count: data.active_feed_count ?? 0,
      });
    } catch (err) {
      console.error('Metrics fetch failed:', err);
    }
  };

  const loadAlerts = async () => {
    try {
      const res = await fetch('/api/dashboard/alerts');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      setAlerts(data.alerts ?? []);
    } catch (err) {
      console.error('Alerts fetch failed:', err);
    }
  };

  const loadNarratives = async () => {
    setNarrativesLoading(true);
    try {
      const res = await fetch('/api/dashboard/narratives');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      setNarratives(Array.isArray(data.narratives) ? data.narratives : []);
    } catch (err) {
      console.error('Narratives fetch failed:', err);
      setNarratives([]);
    } finally {
      setNarrativesLoading(false);
    }
  };

  const loadEmergingSignals = async () => {
    setEmergingLoading(true);
    setEmergingError(null);
    try {
      const res = await fetch('/api/dashboard/emerging-signals');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      setEmergingEntities(Array.isArray(data.entities) ? data.entities : []);
      setEmergingTopics(Array.isArray(data.topics) ? data.topics : []);
    } catch (err) {
      console.error('Emerging signals fetch failed:', err);
      setEmergingError('Could not load emerging signals.');
    }
    setEmergingLoading(false);
  };

  const loadYoutubeSignals = async () => {
    try {
      const res = await fetch(`/api/dashboard/articles?platforms=youtube&limit=${YOUTUBE_PAGE_SIZE}&offset=0`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const payload = await res.json();
      const rawArticles = Array.isArray(payload.articles) ? payload.articles : [];
      setYtVideos(mapYoutubeArticles(rawArticles));
    } catch (err) {
      console.error('YouTube fetch failed:', err);
      setYtVideos([]);
    }
  };

  const addEmergingEntity = async (entity: EmergingEntity) => {
    setAddingSignalId(entity.entity_id);
    try {
      const res = await fetch('/api/dashboard/watchlist/manage', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ entity_id: entity.entity_id }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await loadWatchlist();
      await loadEmergingSignals();
    } catch (err) {
      console.error('Add emerging entity failed:', err);
    } finally {
      setAddingSignalId(null);
    }
  };

  useEffect(() => {
    const init = async () => {
      await loadWatchlist();
      loadArticles();
      loadAlerts();
      loadMetrics();
      loadNarratives();
      loadEmergingSignals();
      loadYoutubeSignals();
    };
    init();
  }, []);

  const loadMoreRef = useRef(loadMoreArticles);
  loadMoreRef.current = loadMoreArticles;

  const handleCommandScroll = useCallback(() => {
    const el = commandScrollRef.current;
    if (!el || loadingMoreArticles || !hasMoreArticles) return;
    const pct = (el.scrollTop + el.clientHeight) / el.scrollHeight;
    if (pct >= 0.86) loadMoreRef.current();
  }, [loadingMoreArticles, hasMoreArticles]);

  const sortedWatchlist = useMemo(() => {
    return [...watchlist].sort((a, b) => {
      const volumeDelta = (b.article_count_7d ?? 0) - (a.article_count_7d ?? 0);
      if (volumeDelta !== 0) return volumeDelta;
      return Math.abs(b.current_score ?? 0) - Math.abs(a.current_score ?? 0);
    });
  }, [watchlist]);

  const whatChangedItems = useMemo<WhatChangedItem[]>(() => {
    const items: WhatChangedItem[] = [];

    for (const entity of sortedWatchlist
      .filter((item) => (item.article_count_7d ?? 0) > 0 || item.volume_trend === 'rising' || item.trend !== 'stable')
      .slice(0, 2)) {
      const volume = volumeLabel(entity.article_count_7d);
      items.push({
        id: `watchlist-${entity.entity_id}`,
        signalType: 'Watchlist',
        title: `${entity.entity_name} moved inside the watchlist`,
        reason: `${volume.toLowerCase()} with ${entity.article_count_7d ?? 0} articles in 7 days and sentiment ${formatScore(entity.current_score)}.`,
        entityTopic: entity.entity_name,
        articleCount: entity.article_count_7d ?? 0,
        score: entity.current_score ?? undefined,
        prompt: `Explain what changed around ${entity.entity_name} using OpenPulse evidence.`,
      });
    }

    for (const narrative of [...narratives]
      .sort((a, b) => {
        const watchlistDelta = Number(Boolean(b.is_watchlist)) - Number(Boolean(a.is_watchlist));
        if (watchlistDelta !== 0) return watchlistDelta;
        const magDelta = Math.abs(b.magnitude || 0) - Math.abs(a.magnitude || 0);
        if (magDelta !== 0) return magDelta;
        return new Date(b.detected_at ?? 0).getTime() - new Date(a.detected_at ?? 0).getTime();
      })
      .slice(0, 2)) {
      items.push({
        id: `narrative-${narrative.id}`,
        signalType: 'Narrative',
        title: narrativeTitle(narrative),
        reason: narrative.why_this_matters ?? `${narrative.entity_name} has an active narrative shift.`,
        entityTopic: narrative.entity_name,
        time: narrative.detected_at,
        sourceCount: narrative.source_count,
        prompt: `Explain this narrative shift around ${narrative.entity_name} using OpenPulse evidence.`,
      });
    }

    for (const alert of alerts.slice(0, 1)) {
      items.push({
        id: `alert-${alert.id}`,
        signalType: 'Alert',
        title: `${severityLabel(alert.severity)} alert on ${alert.entity_name}`,
        reason: alert.description || `${alert.condition_type} triggered for a tracked entity.`,
        entityTopic: alert.entity_name,
        time: alert.triggered_at,
        severity: alert.severity,
        prompt: `Explain the alert around ${alert.entity_name} using OpenPulse evidence.`,
      });
    }

    if (emergingEntities[0]) {
      const entity = emergingEntities[0];
      items.push({
        id: `emerging-entity-${entity.entity_id}`,
        signalType: 'Emerging',
        title: `${entity.name} is emerging outside the watchlist`,
        reason: entity.reason,
        entityTopic: entity.name,
        time: entity.latest_seen_at,
        sourceCount: entity.source_count,
        mentionCount: entity.mention_count,
        emergingEntity: entity,
        prompt: `Why is ${entity.name} emerging in recent OpenPulse coverage?`,
      });
    }

    if (emergingTopics[0]) {
      const topic = emergingTopics[0];
      items.push({
        id: `emerging-topic-${topic.topic}`,
        signalType: 'Emerging',
        title: `${topic.label} is gaining coverage`,
        reason: topic.reason,
        entityTopic: topic.label,
        time: topic.latest_seen_at,
        sourceCount: topic.source_count,
        articleCount: topic.article_count,
        prompt: `Explain the emerging signal around ${topic.label} using OpenPulse evidence.`,
      });
    }

    const highSignalArticle = [...articles].sort((a, b) => Math.abs(b.sentiment_score) - Math.abs(a.sentiment_score))[0];
    if (highSignalArticle) {
      items.push({
        id: `evidence-${highSignalArticle.id}`,
        signalType: 'Evidence',
        title: highSignalArticle.title,
        reason: `${highSignalArticle.source_name} published a ${highSignalArticle.signal_type.toLowerCase()} item.`,
        entityTopic: highSignalArticle.source_name,
        time: highSignalArticle.published_at,
        articleId: highSignalArticle.id,
        score: highSignalArticle.sentiment_score,
        prompt: `Summarise the latest evidence around ${highSignalArticle.title} using OpenPulse context.`,
      });
    }

    if (ytVideos[0]) {
      const video = ytVideos[0];
      items.push({
        id: `video-${video.id}`,
        signalType: 'YouTube',
        title: video.title,
        reason: `Latest video signal from ${video.source_name}.`,
        entityTopic: video.source_name,
        time: video.published_at,
        articleId: video.id,
        prompt: `Analyse this YouTube signal using the available OpenPulse metadata and evidence.`,
      });
    }

    return items.slice(0, 6);
  }, [alerts, articles, emergingEntities, emergingTopics, narratives, sortedWatchlist, ytVideos]);

  const inboxLoading = watchlistLoading && articlesLoading && emergingLoading && narrativesLoading;

  return (
    <div
      className="-mx-8 -mt-6"
      style={{
        display: 'flex',
        flexDirection: 'column',
        height: 'calc(100vh - 72px)',
        overflow: 'hidden',
        background: 'var(--op-bg)',
      }}
    >
      <style>{`
        .op-kpi-strip {
          flex-shrink: 0;
          display: grid;
          grid-template-columns: repeat(4, minmax(0, 1fr));
          border-bottom: 1px solid var(--op-border);
        }
        .op-kpi { padding: 18px 24px; }
        .op-kpi + .op-kpi { border-left: 1px solid var(--op-border); }
        .op-kpi-value {
          font-family: var(--op-font-data);
          font-weight: 700;
          font-size: 28px;
          color: var(--op-text-data);
          line-height: 1.1;
          display: flex;
          align-items: center;
          gap: 10px;
        }
        .op-kpi-label {
          margin-top: 4px;
          font-size: 10px;
          letter-spacing: 0.06em;
          text-transform: uppercase;
          color: var(--op-text-label);
        }
        .op-kpi-delta { margin-top: 4px; font-size: 11px; color: var(--op-text-label); }
        .op-dot {
          width: 8px;
          height: 8px;
          border-radius: 50%;
          background: var(--op-positive);
          display: inline-block;
        }
        .op-mid {
          display: grid;
          grid-template-columns: 55fr 45fr;
          border-bottom: 1px solid var(--op-border);
        }
        .op-mid > section { padding: var(--op-gap-lg); }
        .op-mid > section + section { border-left: 1px solid var(--op-border); }
        .op-feeds { display: grid; grid-template-columns: 1fr 1fr; }
        .op-feeds > section { padding: var(--op-gap-lg); min-width: 0; }
        .op-feeds > section + section { border-left: 1px solid var(--op-border); }
        .op-section-label {
          display: block;
          font-size: 10px;
          letter-spacing: 0.08em;
          text-transform: uppercase;
          color: var(--op-text-label);
          font-weight: 500;
          padding-bottom: 10px;
          border-bottom: 1px solid var(--op-border);
        }
        .op-coming-soon {
          margin-top: var(--op-gap-md);
          height: 180px;
          display: flex;
          align-items: center;
          justify-content: center;
          border: 1px dashed var(--op-border);
        }
        .op-coming-soon span {
          font-family: var(--op-font-data);
          font-size: 11px;
          letter-spacing: 0.1em;
          color: var(--op-text-meta);
        }
        .op-signal-row {
          min-height: 50px;
          padding: 10px 0;
          border-bottom: 1px solid var(--op-border);
          display: flex;
          align-items: flex-start;
          justify-content: space-between;
          gap: var(--op-gap-md);
          transition: background var(--op-motion-fast);
        }
        .op-signal-row:hover { background: var(--op-surface-alt); }
        .op-signal-row.op-bar-neg { border-left: 2px solid var(--op-negative); padding-left: 10px; }
        .op-signal-row.op-bar-pos { border-left: 2px solid var(--op-positive); padding-left: 10px; }
        .op-signal-meta { font-size: 10px; color: var(--op-text-meta); }
        .op-signal-headline {
          margin-top: 3px;
          font-size: 13px;
          font-weight: 500;
          color: var(--op-text-primary);
        }
        .op-signal-headline a { color: inherit; text-decoration: none; }
        .op-signal-headline a:hover { text-decoration: underline; }
        .op-signal-side {
          display: flex;
          flex-direction: column;
          align-items: flex-end;
          gap: 4px;
          white-space: nowrap;
          padding-top: 2px;
        }
        .op-score { font-family: var(--op-font-data); font-size: 11px; }
        .op-ask-pulse {
          font-size: 10px;
          font-variant: small-caps;
          letter-spacing: 0.04em;
          color: var(--op-brand);
          text-decoration: none;
        }
        .op-ask-pulse:hover { text-decoration: underline; }
        .op-add-btn {
          background: none;
          border: none;
          padding: 0;
          cursor: pointer;
          font-size: 10px;
          font-variant: small-caps;
          letter-spacing: 0.04em;
          color: var(--op-text-label);
          transition: color var(--op-motion-fast);
        }
        .op-add-btn:hover { color: var(--op-text-primary); }
        .op-add-btn:disabled { opacity: 0.5; cursor: default; }
        .op-feed-status {
          padding: 12px 0;
          font-size: 10px;
          letter-spacing: 0.08em;
          text-transform: uppercase;
          color: var(--op-text-meta);
          font-family: var(--op-font-data);
        }
        .op-retry-btn {
          background: none;
          border: none;
          padding: 12px 0;
          cursor: pointer;
          font-size: 11px;
          color: var(--op-brand);
        }
        .op-retry-btn:hover { text-decoration: underline; }
        .op-inline-link { font-size: 11px; color: var(--op-brand); text-decoration: none; }
        .op-inline-link:hover { text-decoration: underline; }
        @media (max-width: 1100px) {
          .op-kpi-strip { grid-template-columns: repeat(2, minmax(0, 1fr)); }
          .op-mid, .op-feeds { grid-template-columns: 1fr; }
          .op-mid > section + section, .op-feeds > section + section {
            border-left: none;
            border-top: 1px solid var(--op-border);
          }
        }
      `}</style>

      <div className="op-kpi-strip">
        <div className="op-kpi">
          <div className="op-kpi-value">{metrics ? metrics.articles_24h.toLocaleString() : '—'}</div>
          <div className="op-kpi-label">Articles · 24H</div>
          <div className="op-kpi-delta">
            {metrics ? `${metrics.articles_7d.toLocaleString()} in 7 days` : 'loading'}
          </div>
        </div>
        <div className="op-kpi">
          <div className="op-kpi-value">{watchlistLoading ? '—' : watchlist.length.toLocaleString()}</div>
          <div className="op-kpi-label">Entities Tracked</div>
          <div className="op-kpi-delta">on watchlist</div>
        </div>
        <div className="op-kpi">
          <div className="op-kpi-value">{metrics ? metrics.active_shifts.toLocaleString() : '—'}</div>
          <div className="op-kpi-label">Active Shifts</div>
          <div className="op-kpi-delta">
            {metrics && metrics.active_shifts > 0 ? 'narrative movement' : 'stable'}
          </div>
        </div>
        <div className="op-kpi">
          <div className="op-kpi-value">
            {metrics ? (
              <>
                <span className="op-dot op-pulse" />
                LIVE
              </>
            ) : (
              '—'
            )}
          </div>
          <div className="op-kpi-label">Pipeline</div>
          <div className="op-kpi-delta">
            {metrics ? `${metrics.active_feed_count} feeds active` : 'connecting'}
          </div>
        </div>
      </div>

      <div
        ref={commandScrollRef}
        onScroll={handleCommandScroll}
        style={{ flex: 1, minHeight: 0, overflowY: 'auto', overflowX: 'hidden' }}
      >
        <div className="op-mid">
          <section>
            <span className="op-section-label" style={{ borderBottom: 'none', paddingBottom: 0 }}>
              Entity Sentiment · 14 Days
            </span>
            <div className="op-coming-soon">
              <span>COMING SOON</span>
            </div>
          </section>
          <section>
            <span className="op-section-label" style={{ borderBottom: 'none', paddingBottom: 0 }}>
              Party Sentiment · 30 Days
            </span>
            <div className="op-coming-soon">
              <span>COMING SOON</span>
            </div>
          </section>
        </div>

        <div className="op-feeds">
          <section>
            <span className="op-section-label">Signal Inbox</span>
            {inboxLoading ? (
              <div className="op-feed-status">Loading signals…</div>
            ) : whatChangedItems.length === 0 ? (
              <div className="op-feed-status">
                {watchlistError ?? emergingError ?? 'No signal movement detected yet.'}
              </div>
            ) : (
              <div>
                {whatChangedItems.map((item) => (
                  <InboxRow
                    key={item.id}
                    item={item}
                    addingSignalId={addingSignalId}
                    onAddEntity={addEmergingEntity}
                  />
                ))}
              </div>
            )}
          </section>

          <section>
            <span className="op-section-label">Latest Evidence</span>
            {articlesLoading ? (
              <div className="op-feed-status">Loading evidence…</div>
            ) : articlesError ? (
              <button onClick={() => loadArticles()} className="op-retry-btn">
                {articlesError}
              </button>
            ) : articles.length === 0 ? (
              watchlist.length === 0 ? (
                <div style={{ padding: '12px 0' }}>
                  <p style={{ fontSize: 12, color: 'var(--op-text-label)' }}>
                    Add entities to your watchlist to see relevant evidence.
                  </p>
                  <Link href="/dashboard/entities" className="op-inline-link">
                    Go to Entities →
                  </Link>
                </div>
              ) : (
                <div className="op-feed-status">No evidence items in the current window.</div>
              )
            ) : (
              <div>
                {articles.map((article) => (
                  <EvidenceRow key={article.id} article={article} />
                ))}
                {loadingMoreArticles && <div className="op-feed-status">Loading more…</div>}
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
