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
  prompt: string;
}

const YOUTUBE_PAGE_SIZE = 20;

function volumeLabel(count7d: number | undefined): { label: string; color: string } {
  const n = count7d ?? 0;
  if (n >= 20) return { label: 'HIGH VOLUME', color: 'var(--accent)' };
  if (n >= 5) return { label: 'NORMAL', color: 'var(--ink-secondary)' };
  if (n > 0) return { label: 'LOW COVERAGE', color: 'var(--ink-muted)' };
  return { label: 'NO COVERAGE', color: 'var(--ink-muted)' };
}

function formatScore(score: number | null): string {
  if (score === null) return '—';
  const sign = score > 0 ? '+' : '';
  return `${sign}${score.toFixed(2)}`;
}

function scoreColor(score: number | null): string {
  if (score === null) return 'var(--ink-muted)';
  if (score > 0.1) return 'var(--positive)';
  if (score < -0.1) return 'var(--negative)';
  return 'var(--ink-secondary)';
}

function trendChar(trend: string): string {
  if (trend === 'rising') return '↑';
  if (trend === 'falling') return '↓';
  return '→';
}

function trendColor(trend: string): string {
  if (trend === 'rising') return 'var(--positive)';
  if (trend === 'falling') return 'var(--negative)';
  return 'var(--ink-secondary)';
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

function borderClass(score: number): string {
  if (score < -0.3) return 'border-l-[3px] border-l-[var(--accent)]';
  if (score > 0.3) return 'border-l-[3px] border-l-[var(--positive)]';
  return '';
}

function severityLabel(sev: string): string {
  if (sev === 'high' || sev === 'critical') return 'CRITICAL';
  if (sev === 'medium') return 'WARNING';
  return 'INFO';
}

function severityColor(sev?: string): string {
  if (sev === 'high' || sev === 'critical') return 'var(--accent)';
  if (sev === 'medium') return 'var(--warning)';
  return 'var(--ink-muted)';
}

function classifySignal(score: number): string {
  if (score > 0.5) return 'BULLISH SENTIMENT';
  if (score > 0) return 'INFORMATION';
  if (score > -0.3) return 'NEUTRAL';
  if (score > -0.6) return 'CAUTIONARY SIGNAL';
  return 'CRITICAL ALERT';
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function getThumb(v: any): string {
  if (v.thumbnail_url) return v.thumbnail_url;
  if (v.metadata?.thumbnail) return v.metadata.thumbnail;
  if (v.metadata?.thumbnailUrl) return v.metadata.thumbnailUrl;
  if (v.metadata?.thumbnails?.medium?.url) return v.metadata.thumbnails.medium.url;
  if (v.metadata?.thumbnails?.default?.url) return v.metadata.thumbnails.default.url;
  const videoId = v.metadata?.videoId;
  if (videoId) return `https://img.youtube.com/vi/${videoId}/mqdefault.jpg`;
  return '';
}

function linkedEntityLabel(article: Article): string | null {
  const firstMention = article.entity_mentions?.find((mention) => mention.entity_name || mention.name || mention.entity_id);
  if (!firstMention) return null;
  return firstMention.entity_name ?? firstMention.name ?? 'linked entity';
}

function getRiskLevel(score: number | null) {
  if (score === null) return { label: 'NO DATA', color: 'var(--ink-muted)' };
  if (score <= -0.5) return { label: 'HIGH RISK', color: 'var(--negative)' };
  if (score <= -0.2) return { label: 'ELEVATED', color: 'var(--warning)' };
  if (score >= 0.3) return { label: 'POSITIVE', color: 'var(--positive)' };
  return { label: 'STABLE', color: 'var(--ink-muted)' };
}

function narrativeTitle(narrative: NarrativeShift): string {
  return cleanNarrativeLabel(narrative.narrative_tag ?? narrative.shift_type ?? 'Narrative shift');
}

export default function CommandCenter() {
  const [watchlist, setWatchlist] = useState<WatchlistEntity[]>([]);
  const [articles, setArticles] = useState<Article[]>([]);
  const [alerts, setAlerts] = useState<AlertEvent[]>([]);
  const [watchlistLoading, setWatchlistLoading] = useState(true);
  const [articlesLoading, setArticlesLoading] = useState(true);
  const [watchlistError, setWatchlistError] = useState<string | null>(null);
  const [articlesError, setArticlesError] = useState<string | null>(null);
  const [expandedArticle, setExpandedArticle] = useState<string | null>(null);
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
  const [youtubeOffset, setYoutubeOffset] = useState(0);
  const [hasMoreYoutube, setHasMoreYoutube] = useState(true);
  const [youtubeLoading, setYoutubeLoading] = useState(true);
  const [youtubeLoadingMore, setYoutubeLoadingMore] = useState(false);
  const [youtubeError, setYoutubeError] = useState<string | null>(null);
  const commandScrollRef = useRef<HTMLDivElement | null>(null);
  const youtubeScrollRef = useRef<HTMLDivElement | null>(null);
  const youtubeLoadingRef = useRef(false);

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
      setWatchlistError('Failed to load. Refresh to retry.');
      setWatchlistLoading(false);
      return [];
    }
  };

  const mapArticles = (data: Record<string, unknown>[]): Article[] => {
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

  const mapYoutubeArticles = useCallback((data: Record<string, unknown>[]): Article[] => {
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
  }, []);

  const loadYoutubePage = useCallback(async (offset: number, reset = false) => {
    if (youtubeLoadingRef.current) return;

    youtubeLoadingRef.current = true;
    if (reset) {
      setYoutubeLoading(true);
      setYoutubeError(null);
    } else {
      setYoutubeLoadingMore(true);
    }

    try {
      const res = await fetch(`/api/dashboard/articles?platforms=youtube&limit=${YOUTUBE_PAGE_SIZE}&offset=${offset}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const payload = await res.json();
      const rawArticles = Array.isArray(payload.articles) ? payload.articles : [];
      const mapped = mapYoutubeArticles(rawArticles);

      setYtVideos((prev) => {
        if (reset) return mapped;
        const seen = new Set(prev.map((video) => video.id));
        return [...prev, ...mapped.filter((video) => !seen.has(video.id))];
      });
      setYoutubeOffset(offset + rawArticles.length);
      setHasMoreYoutube(Boolean(payload.hasMore) && rawArticles.length > 0);
    } catch (err) {
      console.error('YouTube fetch failed:', err);
      setYoutubeError('Could not load YouTube signals.');
      if (reset) setYtVideos([]);
      setHasMoreYoutube(false);
    } finally {
      youtubeLoadingRef.current = false;
      setYoutubeLoading(false);
      setYoutubeLoadingMore(false);
    }
  }, [mapYoutubeArticles]);

  useEffect(() => {
    const init = async () => {
      await loadWatchlist();
      loadArticles();
      loadAlerts();
      loadMetrics();
      loadNarratives();
      loadEmergingSignals();
    };
    init();
  }, []);

  useEffect(() => {
    loadYoutubePage(0, true);
  }, [loadYoutubePage]);

  const loadMoreRef = useRef(loadMoreArticles);
  loadMoreRef.current = loadMoreArticles;

  const handleCommandScroll = useCallback(() => {
    const el = commandScrollRef.current;
    if (!el || loadingMoreArticles || !hasMoreArticles) return;
    const pct = (el.scrollTop + el.clientHeight) / el.scrollHeight;
    if (pct >= 0.86) loadMoreRef.current();
  }, [loadingMoreArticles, hasMoreArticles]);

  const handleYoutubeScroll = useCallback(() => {
    const el = youtubeScrollRef.current;
    if (!el || youtubeLoadingRef.current || !hasMoreYoutube) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (distanceFromBottom <= 120) {
      loadYoutubePage(youtubeOffset, false);
    }
  }, [hasMoreYoutube, loadYoutubePage, youtubeOffset]);

  useEffect(() => {
    const el = youtubeScrollRef.current;
    if (!el || !hasMoreYoutube || youtubeLoading || youtubeLoadingMore || youtubeLoadingRef.current) return;
    if (ytVideos.length > 0 && el.scrollHeight <= el.clientHeight + 80) {
      loadYoutubePage(youtubeOffset, false);
    }
  }, [hasMoreYoutube, loadYoutubePage, youtubeLoading, youtubeLoadingMore, youtubeOffset, ytVideos.length]);

  const today = new Date().toLocaleDateString('en-ZA', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });

  const sortedWatchlist = useMemo(() => {
    return [...watchlist].sort((a, b) => {
      const volumeDelta = (b.article_count_7d ?? 0) - (a.article_count_7d ?? 0);
      if (volumeDelta !== 0) return volumeDelta;
      return Math.abs(b.current_score ?? 0) - Math.abs(a.current_score ?? 0);
    });
  }, [watchlist]);

  const emergingItems = useMemo(() => [
    ...emergingEntities.slice(0, 3).map((entity) => ({ kind: 'entity' as const, entity })),
    ...emergingTopics.slice(0, 2).map((topic) => ({ kind: 'topic' as const, topic })),
  ].slice(0, 5), [emergingEntities, emergingTopics]);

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
        reason: `${volume.label.toLowerCase()} with ${entity.article_count_7d ?? 0} articles in 7 days and sentiment ${formatScore(entity.current_score)}.`,
        entityTopic: entity.entity_name,
        articleCount: entity.article_count_7d ?? 0,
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

    return items.slice(0, 5);
  }, [alerts, articles, emergingEntities, emergingTopics, narratives, sortedWatchlist, ytVideos]);

  return (
    <div
      className="-mx-8 -mt-6"
      style={{
        display: 'flex',
        flexDirection: 'column',
        height: 'calc(100vh - 72px)',
        overflow: 'hidden',
      }}
    >
      <style>{`
        @keyframes slideIn {
          from { opacity: 0; transform: translateY(8px); }
          to { opacity: 1; transform: translateY(0); }
        }
        .panel-enter {
          animation: slideIn 0.3s ease forwards;
          opacity: 0;
        }
        .panel-enter-1 { animation-delay: 0.05s; }
        .panel-enter-2 { animation-delay: 0.15s; }
        .panel-enter-3 { animation-delay: 0.25s; }
        .panel-header-text {
          font-size: 11px;
          font-weight: 700;
          letter-spacing: 0.12em;
          color: var(--ink);
          text-transform: uppercase;
        }
        .signal-card {
          transition: border-color 140ms ease, background 140ms ease, transform 140ms ease, box-shadow 140ms ease, filter 140ms ease;
        }
        .signal-card:hover {
          border-color: var(--border-strong);
          background: var(--bg-elevated);
          transform: translateY(-1px);
          filter: brightness(1.03);
        }
        .pulse-action {
          transition: color 140ms ease, opacity 140ms ease;
        }
        .pulse-action::after {
          content: " ->";
          color: var(--ink-muted);
          transition: color 140ms ease;
        }
        .pulse-action:hover {
          color: var(--accent);
          opacity: 0.85;
        }
        .pulse-action:hover::after {
          color: var(--accent);
        }
        .command-grid {
          display: grid;
          grid-template-columns: minmax(260px, 0.9fr) minmax(0, 1.35fr);
          gap: 18px;
        }
        .evidence-grid {
          display: grid;
          grid-template-columns: minmax(0, 1fr) minmax(280px, 320px);
          gap: 18px;
          align-items: start;
        }
        .youtube-signal-panel {
          display: flex;
          flex-direction: column;
          max-height: min(72vh, 680px);
        }
        .youtube-signal-scroll {
          min-height: 0;
          max-height: min(58vh, 590px);
          overflow-y: auto;
          overflow-x: hidden;
          padding-right: 8px;
          margin-right: -6px;
          scrollbar-gutter: stable;
        }
        @media (max-width: 1100px) {
          .command-grid,
          .evidence-grid {
            grid-template-columns: 1fr;
          }
          .youtube-signal-panel {
            max-height: none;
          }
          .youtube-signal-scroll {
            max-height: 520px;
          }
        }
      `}</style>

      {metrics && (
        <div
          style={{
            flexShrink: 0,
            display: 'grid',
            gridTemplateColumns: 'repeat(5, minmax(0, 1fr))',
            gap: '12px',
            padding: '12px 32px',
            borderBottom: '1px solid var(--border)',
            background: 'var(--background)',
          }}
        >
          {[
            { val: metrics.articles_24h, label: '24H ARTICLES' },
            { val: metrics.articles_7d, label: '7D ARTICLES' },
            { val: metrics.active_shifts, label: 'ACTIVE SHIFTS' },
            { val: metrics.youtube_videos_24h, label: '24H YOUTUBE' },
            { val: metrics.active_feed_count, label: 'ACTIVE FEEDS' },
          ].map((m) => (
            <div key={m.label}>
              <span style={{
                fontFamily: 'var(--font-mono)',
                fontSize: '18px',
                color: 'var(--ink)',
                display: 'block',
                lineHeight: 1.1,
              }}>{m.val.toLocaleString()}</span>
              <span style={{
                fontSize: '9px',
                letterSpacing: '0.1em',
                textTransform: 'uppercase',
                color: 'var(--ink-muted)',
                fontFamily: 'var(--font-mono)',
                display: 'block',
                marginTop: '2px',
              }}>{m.label}</span>
            </div>
          ))}
        </div>
      )}

      <div
        ref={commandScrollRef}
        onScroll={handleCommandScroll}
        className="panel-scroll"
        style={{
          flex: 1,
          minHeight: 0,
          overflowY: 'auto',
          overflowX: 'hidden',
          padding: '20px 32px 92px',
          background: 'var(--background)',
        }}
      >
        <div style={{ display: 'grid', gap: 18, maxWidth: 1280, margin: '0 auto' }}>
          <section
            className="panel-enter panel-enter-1"
            style={{
              border: '1px solid var(--border)',
              background: 'var(--bg-surface)',
              padding: 18,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 16, marginBottom: 14 }}>
              <div>
                <div className="panel-header-text">WHAT CHANGED</div>
                <p className="text-xs text-[var(--ink-muted)] mt-1">
                  The most important movement across tracked entities, narratives, emerging signals, evidence, and video.
                </p>
              </div>
              <span className="label-caps">{today}</span>
            </div>

            {watchlistLoading && articlesLoading && emergingLoading && narrativesLoading ? (
              <div className="grid gap-3">
                {[1, 2, 3].map((i) => <div key={i} className="skeleton-line w-2/3" />)}
              </div>
            ) : whatChangedItems.length === 0 ? (
              <p className="text-sm text-[var(--ink-muted)]">No command-centre movement detected yet.</p>
            ) : (
              <div style={{ display: 'grid', gap: 10 }}>
                {whatChangedItems.map((item) => (
                  <div
                    key={item.id}
                    className="signal-card"
                    style={{
                      display: 'grid',
                      gridTemplateColumns: 'minmax(0, 1fr) auto',
                      gap: 14,
                      alignItems: 'start',
                      padding: '13px 14px',
                      border: '1px solid var(--border)',
                      background: 'var(--bg-elevated)',
                    }}
                  >
                    <div style={{ minWidth: 0 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 5 }}>
                        <span
                          className="label-caps text-[0.5625rem]"
                          style={{ color: item.severity ? severityColor(item.severity) : 'var(--accent)' }}
                        >
                          {item.signalType.toUpperCase()}
                        </span>
                        {item.entityTopic && (
                          <span className="label-caps text-[0.5625rem]">{item.entityTopic}</span>
                        )}
                        {item.time && (
                          <span className="label-caps text-[0.5625rem]">{timeAgo(item.time)}</span>
                        )}
                      </div>
                      <h2 className="font-display text-base font-medium text-[var(--ink)] leading-snug line-clamp-2">
                        {item.title}
                      </h2>
                      <p className="text-xs text-[var(--ink-secondary)] mt-1 leading-relaxed line-clamp-2">
                        {item.reason}
                      </p>
                      <div className="flex items-center gap-3 mt-2 text-[0.625rem] tracking-[0.08em] uppercase text-[var(--ink-muted)]">
                        {typeof item.sourceCount === 'number' && <span>{item.sourceCount} sources</span>}
                        {typeof item.mentionCount === 'number' && <span>{item.mentionCount} mentions</span>}
                        {typeof item.articleCount === 'number' && <span>{item.articleCount} articles</span>}
                      </div>
                    </div>
                    <Link
                      href={agentPromptHref(item.prompt, item.articleId)}
                      className="pulse-action shrink-0 text-[0.625rem] tracking-[0.12em] uppercase text-[var(--accent)] hover:underline"
                    >
                      Ask PULSE
                    </Link>
                  </div>
                ))}
              </div>
            )}
          </section>

          <div className="command-grid panel-enter panel-enter-2">
            <section
              style={{
                border: '1px solid var(--border)',
                background: 'var(--bg-surface)',
                padding: 16,
                minWidth: 0,
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'baseline', marginBottom: 12 }}>
                <div>
                  <div className="panel-header-text">WATCHLIST MOVEMENT</div>
                  <p className="text-xs text-[var(--ink-muted)] mt-1">
                    Monitored entities ranked by recent coverage and sentiment movement.
                  </p>
                </div>
                <Link href="/dashboard/entities" className="text-[0.625rem] tracking-[0.12em] uppercase text-[var(--accent)] hover:underline">
                  Manage
                </Link>
              </div>

              {watchlistLoading ? (
                <div className="space-y-3">
                  {[1, 2, 3].map((i) => <div key={i} className="skeleton-line w-full" />)}
                </div>
              ) : watchlistError ? (
                <button onClick={loadWatchlist} className="text-sm text-[var(--accent)] hover:underline">
                  {watchlistError}
                </button>
              ) : sortedWatchlist.length === 0 ? (
                <p className="text-sm text-[var(--ink-muted)]">No watchlist movement detected yet.</p>
              ) : (
                <div style={{ display: 'grid', gap: 8 }}>
                  {sortedWatchlist.slice(0, 8).map((entity) => {
                    const risk = getRiskLevel(entity.current_score);
                    const volume = volumeLabel(entity.article_count_7d);
                    return (
                      <Link
                        key={entity.entity_id}
                        href={`/dashboard/entities?id=${entity.entity_id}`}
                        className="signal-card block"
                        style={{
                          border: '1px solid var(--border)',
                          background: 'var(--bg-elevated)',
                          padding: '11px 12px',
                          textDecoration: 'none',
                        }}
                      >
                        <div className="flex items-start justify-between gap-3">
                          <div className="min-w-0">
                            <div className="text-sm font-medium text-[var(--ink)] truncate">{entity.entity_name}</div>
                            <div className="flex items-center gap-2 mt-2 flex-wrap text-[0.625rem] tracking-[0.08em] uppercase">
                              <span style={{ color: volume.color }}>{volume.label}</span>
                              <span className="text-[var(--ink-muted)]">{entity.article_count_7d ?? 0} / 7D</span>
                              <span style={{ color: risk.color }}>{risk.label}</span>
                            </div>
                          </div>
                          <div className="shrink-0 text-right">
                            <div className="font-mono text-sm font-medium" style={{ color: scoreColor(entity.current_score) }}>
                              {formatScore(entity.current_score)}
                            </div>
                            <div className="font-mono text-sm mt-1" style={{ color: trendColor(entity.trend) }}>
                              {trendChar(entity.trend)}
                            </div>
                          </div>
                        </div>
                      </Link>
                    );
                  })}
                </div>
              )}
            </section>

            <section
              style={{
                border: '1px solid var(--border)',
                background: 'var(--bg-surface)',
                padding: 16,
                minWidth: 0,
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'baseline', marginBottom: 12 }}>
                <div>
                  <div className="panel-header-text">EMERGING SIGNALS</div>
                  <p className="text-xs text-[var(--ink-muted)] mt-1">
                    Untracked entities and topics gaining recent momentum.
                  </p>
                </div>
                <Link href="/dashboard/entities" className="text-[0.625rem] tracking-[0.12em] uppercase text-[var(--accent)] hover:underline">
                  Manage
                </Link>
              </div>

              {emergingLoading ? (
                <div className="space-y-2">
                  {[1, 2].map((i) => <div key={i} className="skeleton-line w-2/3" />)}
                </div>
              ) : emergingError ? (
                <p className="text-sm text-[var(--ink-muted)]">{emergingError}</p>
              ) : emergingItems.length === 0 ? (
                <p className="text-sm text-[var(--ink-muted)]">
                  No emerging signals outside your watchlist right now.
                </p>
              ) : (
                <div className="grid gap-3">
                  {emergingItems.map((item) => {
                    if (item.kind === 'entity') {
                      const entity = item.entity;
                      return (
                        <div key={`entity-${entity.entity_id}`} className="signal-card border border-[var(--border)] bg-[var(--bg-elevated)] p-3">
                          <div className="flex items-start justify-between gap-3">
                            <div className="min-w-0">
                              <div className="flex items-center gap-2 flex-wrap">
                                <span className="text-sm font-medium text-[var(--ink)]">{entity.name}</span>
                                <span className="label-caps text-[0.5625rem]">{entity.type.replace(/_/g, ' ')}</span>
                              </div>
                              <p className="text-xs text-[var(--ink-secondary)] mt-1 line-clamp-2">{entity.reason}</p>
                              <div className="flex items-center gap-3 mt-2 text-[0.625rem] tracking-[0.08em] uppercase text-[var(--ink-muted)]">
                                <span>{entity.mention_count} mentions</span>
                                <span>{entity.source_count} sources</span>
                                <span>{timeAgo(entity.latest_seen_at)}</span>
                              </div>
                            </div>
                            <div className="flex shrink-0 items-center gap-2">
                              <button
                                onClick={() => addEmergingEntity(entity)}
                                disabled={addingSignalId === entity.entity_id}
                                className="border border-[var(--border)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[0.625rem] tracking-[0.12em] uppercase text-[var(--ink-secondary)] hover:border-[var(--accent)] hover:text-[var(--accent)] disabled:opacity-50 transition-colors"
                              >
                                {addingSignalId === entity.entity_id ? 'Adding' : 'Add'}
                              </button>
                              <Link
                                href={agentPromptHref(`Why is ${entity.name} emerging in recent OpenPulse coverage?`)}
                                className="pulse-action text-[0.625rem] tracking-[0.12em] uppercase text-[var(--accent)] hover:underline"
                              >
                                Ask PULSE
                              </Link>
                            </div>
                          </div>
                        </div>
                      );
                    }

                    const topic = item.topic;
                    return (
                      <div key={`topic-${topic.topic}`} className="signal-card border border-[var(--border)] bg-[var(--bg-elevated)] p-3">
                        <div className="flex items-start justify-between gap-3">
                          <div className="min-w-0">
                            <div className="text-sm font-medium text-[var(--ink)]">{topic.label}</div>
                            <p className="text-xs text-[var(--ink-secondary)] mt-1 line-clamp-2">{topic.reason}</p>
                            <div className="flex items-center gap-3 mt-2 text-[0.625rem] tracking-[0.08em] uppercase text-[var(--ink-muted)]">
                              <span>{topic.article_count} articles</span>
                              <span>{topic.source_count} sources</span>
                              <span>{timeAgo(topic.latest_seen_at)}</span>
                            </div>
                          </div>
                          <Link
                            href={agentPromptHref(`Explain the emerging signal around ${topic.label} using OpenPulse evidence.`)}
                            className="pulse-action shrink-0 text-[0.625rem] tracking-[0.12em] uppercase text-[var(--accent)] hover:underline"
                          >
                            Ask PULSE
                          </Link>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          </div>

          <div className="evidence-grid panel-enter panel-enter-3">
            <section
              style={{
                border: '1px solid var(--border)',
                background: 'var(--bg-surface)',
                minWidth: 0,
              }}
            >
              <div
                style={{
                  display: 'flex',
                  alignItems: 'baseline',
                  justifyContent: 'space-between',
                  gap: 12,
                  padding: '16px 16px 10px',
                  borderBottom: '1px solid var(--border)',
                }}
              >
                <div>
                  <div className="panel-header-text">LATEST EVIDENCE</div>
                  <p className="text-xs text-[var(--ink-muted)] mt-1">
                    Recent articles supporting the current intelligence read.
                  </p>
                </div>
                <span className="label-caps">{articles.length} loaded</span>
              </div>

              <div style={{ padding: '4px 0' }}>
                {articlesLoading ? (
                  <div className="space-y-6 p-4">
                    {[1, 2, 3].map((i) => (
                      <div key={i} className="space-y-2">
                        <div className="skeleton-line w-1/4" />
                        <div className="skeleton-line w-3/4" />
                        <div className="skeleton-line w-full" />
                      </div>
                    ))}
                  </div>
                ) : articlesError ? (
                  <button onClick={() => loadArticles()} className="text-sm text-[var(--accent)] hover:underline m-4">
                    {articlesError}
                  </button>
                ) : articles.length === 0 ? (
                  watchlist.length === 0 ? (
                    <div className="p-4">
                      <p className="text-sm text-[var(--ink-muted)]">Add entities to your watchlist to see relevant evidence.</p>
                      <Link href="/dashboard/entities" className="text-sm text-[var(--accent)] hover:underline mt-2 inline-block">
                        Go to Entities →
                      </Link>
                    </div>
                  ) : (
                    <p className="text-sm text-[var(--ink-muted)] p-4">No evidence items in the current window.</p>
                  )
                ) : (
                  <div className="space-y-0">
                    {articles.map((article) => (
                      <div key={article.id}>
                        <div
                          onClick={() =>
                            setExpandedArticle(expandedArticle === article.id ? null : article.id)
                          }
                          className={`signal-card ${borderClass(article.sentiment_score)}`}
                          style={{
                            padding: '16px 16px',
                            borderBottom: '1px solid var(--border)',
                            cursor: 'pointer',
                            transition: 'all 0.2s ease',
                          }}
                          onMouseEnter={(e) => {
                            e.currentTarget.style.background = 'var(--bg-elevated)';
                          }}
                          onMouseLeave={(e) => {
                            e.currentTarget.style.background = 'transparent';
                          }}
                        >
                          <div className="flex items-center gap-3 mb-1">
                            <span className="label-caps text-[0.625rem]">{article.source_name}</span>
                            <span className="label-caps text-[0.625rem]">{timeAgo(article.published_at)}</span>
                            <span className="label-caps text-[0.625rem]">{article.signal_type}</span>
                          </div>
                          {article.url ? (
                            <a
                              href={article.url}
                              target="_blank"
                              rel="noopener noreferrer"
                              onClick={(e) => e.stopPropagation()}
                              style={{ textDecoration: 'none', display: 'block' }}
                              onMouseEnter={(e) => { e.currentTarget.style.color = 'var(--accent)'; }}
                              onMouseLeave={(e) => { e.currentTarget.style.color = 'var(--ink)'; }}
                            >
                              <h3 className="font-display text-base font-medium mt-1 leading-snug line-clamp-2" style={{ color: 'inherit' }}>
                                {article.title}
                              </h3>
                            </a>
                          ) : (
                            <h3 className="font-display text-base font-medium text-[var(--ink)] mt-1 leading-snug line-clamp-2">
                              {article.title}
                            </h3>
                          )}
                          <div className="flex items-center gap-3 mt-2">
                            <span
                              className="font-mono text-xs font-medium"
                              style={{ color: scoreColor(article.sentiment_score) }}
                            >
                              {formatScore(article.sentiment_score)}
                            </span>
                            <Link
                              href={agentPromptHref(`Summarise the latest evidence around ${article.title} using OpenPulse context.`, article.id)}
                              onClick={(e) => e.stopPropagation()}
                              className="pulse-action ml-auto text-[0.625rem] tracking-[0.12em] uppercase text-[var(--accent)] hover:underline"
                            >
                              Ask PULSE
                            </Link>
                          </div>
                        </div>
                        {expandedArticle === article.id && (
                          <div className="bg-[var(--bg-elevated)] px-5 py-4 border-b border-[var(--border)]">
                            <div className="flex items-center gap-4 label-caps text-[0.625rem] mb-2 flex-wrap">
                              <span>SOURCE: {article.source_name}</span>
                              <span>PUBLISHED: {timeAgo(article.published_at)}</span>
                              <span>SIGNAL: {article.signal_type}</span>
                            </div>
                            <p className="text-sm text-[var(--ink-secondary)] leading-relaxed">
                              {article.body_preview || 'Evidence item loaded from current OpenPulse article data.'}
                            </p>
                          </div>
                        )}
                      </div>
                    ))}
                    {loadingMoreArticles && (
                      <div style={{
                        textAlign: 'center',
                        padding: '12px',
                        fontSize: '11px',
                        letterSpacing: '0.1em',
                        color: 'var(--ink-muted)',
                        fontFamily: 'var(--font-mono)',
                      }}>
                        LOADING MORE...
                      </div>
                    )}
                  </div>
                )}
              </div>
            </section>

            <section
              className="youtube-signal-panel"
              style={{
                border: '1px solid var(--border)',
                background: 'var(--bg-surface)',
                padding: 16,
                minWidth: 0,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 12, marginBottom: 12 }}>
                <div>
                  <div className="panel-header-text">YOUTUBE SIGNALS</div>
                  <p className="text-xs text-[var(--ink-muted)] mt-1">
                    Recent video items treated as OpenPulse intelligence signals.
                  </p>
                </div>
                <span className="label-caps">{ytVideos.length} loaded</span>
              </div>

              {youtubeLoading && ytVideos.length === 0 ? (
                <div style={{ fontSize: '11px', color: 'var(--ink-muted)' }}>Loading YouTube signals...</div>
              ) : youtubeError && ytVideos.length === 0 ? (
                <div style={{ fontSize: '11px', color: 'var(--ink-muted)' }}>{youtubeError}</div>
              ) : ytVideos.length === 0 ? (
                <div style={{ fontSize: '11px', color: 'var(--ink-muted)' }}>No recent YouTube signals available.</div>
              ) : (
                <div
                  ref={youtubeScrollRef}
                  onScroll={handleYoutubeScroll}
                  className="panel-scroll youtube-signal-scroll"
                >
                  <div style={{ display: 'grid', gap: 10 }}>
                  {ytVideos.map((v) => {
                    const thumb = getThumb(v);
                    const linkedEntity = linkedEntityLabel(v);
                    const timestamp = v.published_at ?? v.created_at ?? null;
                    return (
                      <div
                        key={v.id}
                        className="signal-card"
                        style={{
                          display: 'grid',
                          gridTemplateColumns: '80px minmax(0, 1fr)',
                          gap: '10px',
                          padding: '9px',
                          border: '1px solid var(--border)',
                          background: 'var(--bg-elevated)',
                        }}
                      >
                        {v.url ? (
                          <a href={v.url} target="_blank" rel="noopener noreferrer" style={{ display: 'block' }}>
                            {thumb ? (
                              // eslint-disable-next-line @next/next/no-img-element
                              <img
                                src={thumb}
                                alt=""
                                style={{
                                  width: '80px',
                                  height: '50px',
                                  objectFit: 'cover',
                                  borderRadius: '2px',
                                }}
                              />
                            ) : (
                              <div style={{ width: '80px', height: '50px', background: 'var(--bg-elevated)', borderRadius: '2px' }} />
                            )}
                          </a>
                        ) : (
                          <div style={{ width: '80px', height: '50px', background: 'var(--bg-elevated)', borderRadius: '2px' }} />
                        )}
                        <div style={{ minWidth: 0 }}>
                          <div className="flex items-center gap-2 mb-1 flex-wrap">
                            <span className="label-caps text-[0.5625rem]">YOUTUBE</span>
                            {linkedEntity && (
                              <span className="label-caps text-[0.5625rem]">{linkedEntity}</span>
                            )}
                          </div>
                          <a
                            href={v.url || undefined}
                            target={v.url ? '_blank' : undefined}
                            rel={v.url ? 'noopener noreferrer' : undefined}
                            style={{
                              fontSize: '11px',
                              color: 'var(--ink)',
                              lineHeight: 1.35,
                              display: '-webkit-box',
                              WebkitLineClamp: 2,
                              WebkitBoxOrient: 'vertical' as const,
                              overflow: 'hidden',
                              textDecoration: 'none',
                            }}
                          >
                            {v.title}
                          </a>
                          <div style={{
                            fontSize: '9px',
                            letterSpacing: '0.08em',
                            color: 'var(--ink-muted)',
                            fontFamily: 'var(--font-mono)',
                            marginTop: '4px',
                            textTransform: 'uppercase',
                          }}>
                            {v.source_name} / {timeAgo(timestamp)}
                          </div>
                          <div className="mt-2 flex items-center gap-3">
                            <Link
                              href={agentPromptHref('Analyse this YouTube signal using the available OpenPulse metadata and evidence.', v.id)}
                              className="pulse-action text-[0.625rem] tracking-[0.12em] uppercase text-[var(--accent)] hover:underline"
                            >
                              Ask PULSE
                            </Link>
                            {v.url && (
                              <a
                                href={v.url}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="pulse-action text-[0.625rem] tracking-[0.12em] uppercase text-[var(--ink-muted)] hover:underline"
                              >
                                Open
                              </a>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                  {youtubeLoadingMore && (
                    <div className="py-2 text-center text-[0.625rem] tracking-[0.12em] uppercase text-[var(--ink-muted)]">
                      Loading older YouTube signals...
                    </div>
                  )}
                  {youtubeError && ytVideos.length > 0 && (
                    <div className="py-2 text-center text-[0.625rem] tracking-[0.12em] uppercase text-[var(--ink-muted)]">
                      Could not load more YouTube signals.
                    </div>
                  )}
                  {!hasMoreYoutube && !youtubeLoadingMore && (
                    <div className="py-2 text-center text-[0.625rem] tracking-[0.12em] uppercase text-[var(--ink-muted)]">
                      End of loaded YouTube signals.
                    </div>
                  )}
                  </div>
                </div>
              )}
            </section>
          </div>
        </div>
      </div>
    </div>
  );
}
