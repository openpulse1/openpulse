'use client';

import { useEffect, useState, useRef, useCallback } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';

interface WatchlistEntity {
  entity_id: string;
  entity_name: string;
  current_score: number | null;
  trend: 'rising' | 'falling' | 'stable';
  article_count_7d?: number;
  article_count_30d?: number;
  volume_trend?: 'rising' | 'falling' | 'stable';
}

function volumeLabel(count7d: number | undefined): { label: string; color: string } {
  const n = count7d ?? 0;
  if (n >= 20) return { label: 'HIGH VOLUME', color: 'var(--accent)' };
  if (n >= 5) return { label: 'NORMAL', color: 'var(--ink-secondary)' };
  if (n > 0) return { label: 'LOW COVERAGE', color: 'var(--ink-muted)' };
  return { label: 'NO COVERAGE', color: 'var(--ink-muted)' };
}

interface Article {
  id: string;
  title: string;
  url: string | null;
  source_name: string;
  published_at: string;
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

function timeAgo(dateStr: string): string {
  const diff = Date.now() - new Date(dateStr).getTime();
  const mins = Math.floor(diff / 60_000);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

function signalTimeAgo(dateStr: string | null): string {
  return dateStr ? timeAgo(dateStr) : 'time unknown';
}

function agentPromptHref(prompt: string): string {
  return `/dashboard/agent?prompt=${encodeURIComponent(prompt)}`;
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

function severityColor(sev: string): string {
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

function getRiskLevel(score: number | null) {
  if (score === null) return { label: 'NO DATA', color: 'var(--ink-muted)' };
  if (score <= -0.5) return { label: 'HIGH RISK', color: 'var(--negative)' };
  if (score <= -0.2) return { label: 'ELEVATED', color: 'var(--warning)' };
  if (score >= 0.3) return { label: 'POSITIVE', color: 'var(--positive)' };
  return { label: 'STABLE', color: 'var(--ink-muted)' };
}

export default function CommandCenter() {
  const router = useRouter();
  const [watchlist, setWatchlist] = useState<WatchlistEntity[]>([]);
  const [articles, setArticles] = useState<Article[]>([]);
  const [alerts, setAlerts] = useState<AlertEvent[]>([]);
  const [watchlistLoading, setWatchlistLoading] = useState(true);
  const [articlesLoading, setArticlesLoading] = useState(true);
  const [alertsLoading, setAlertsLoading] = useState(true);
  const [watchlistError, setWatchlistError] = useState<string | null>(null);
  const [articlesError, setArticlesError] = useState<string | null>(null);
  const [alertsError, setAlertsError] = useState<string | null>(null);
  const [expandedArticle, setExpandedArticle] = useState<string | null>(null);
  const [hoveredEntityId, setHoveredEntityId] = useState<string | null>(null);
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
  const feedRef = useRef<HTMLDivElement | null>(null);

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
        published_at: a.published_at as string,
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
    setAlertsLoading(true);
    setAlertsError(null);
    try {
      const res = await fetch('/api/dashboard/alerts');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      setAlerts(data.alerts ?? []);
    } catch (err) {
      console.error('Alerts fetch failed:', err);
      setAlertsError('Failed to load. Refresh to retry.');
    }
    setAlertsLoading(false);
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

  useEffect(() => {
    const init = async () => {
      await loadWatchlist();
      loadArticles();
      loadAlerts();
      loadMetrics();
      loadEmergingSignals();
    };
    init();
  }, []);

  useEffect(() => {
    const loadYtVideos = async () => {
      try {
        const res = await fetch('/api/dashboard/articles?platforms=youtube&limit=20&offset=0&orderBy=published_at');
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const { articles: data } = await res.json();
        const mapped: Article[] = (data || []).map((a: Record<string, unknown>) => {
          const meta = (a.metadata as Record<string, unknown>) || {};
          return {
            id: a.id as string,
            title: (a.title as string) || '',
            url: (a.url as string) || null,
            source_name: (a.source_name as string) || 'YouTube',
            published_at: a.published_at as string,
            sentiment_score: 0,
            signal_type: 'INFORMATION',
            body_preview: '',
            tags: [] as string[],
            thumbnail_url: (a.thumbnail_url as string) || null,
            metadata: meta,
          };
        });
        setYtVideos(mapped);
      } catch (err) {
        console.error('YouTube fetch failed:', err);
      }
    };
    loadYtVideos();
  }, []);

  const loadMoreRef = useRef(loadMoreArticles);
  loadMoreRef.current = loadMoreArticles;

  const handleFeedScroll = useCallback(() => {
    const el = feedRef.current;
    if (!el || loadingMoreArticles || !hasMoreArticles) return;
    const pct = (el.scrollTop + el.clientHeight) / el.scrollHeight;
    if (pct >= 0.8) loadMoreRef.current();
  }, [loadingMoreArticles, hasMoreArticles]);

  const today = new Date().toLocaleDateString('en-ZA', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });
  const emergingItems = [
    ...emergingEntities.slice(0, 3).map((entity) => ({ kind: 'entity' as const, entity })),
    ...emergingTopics.slice(0, 2).map((topic) => ({ kind: 'topic' as const, topic })),
  ].slice(0, 5);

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
          color: #ffffff;
          text-transform: uppercase;
        }
      `}</style>

      {/* Metrics bar — sits above the three-column layout */}
      {metrics && (
        <div
          style={{
            flexShrink: 0,
            display: 'grid',
            gridTemplateColumns: 'repeat(5, 1fr)',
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

      <div style={{ display: 'flex', flex: 1, overflow: 'hidden', minHeight: 0, gap: 0 }}>
      {/* LEFT: Watchlist */}
      <div
        className="panel-enter panel-enter-1"
        style={{
          display: 'flex',
          flexDirection: 'column',
          width: '260px',
          minWidth: '260px',
          height: '100%',
          overflow: 'hidden',
          borderRight: '1px solid rgba(255,255,255,0.08)',
        }}
      >
        <div
          className="panel-header-text"
          style={{
            flexShrink: 0,
            padding: '16px 20px 10px',
            borderBottom: '1px solid rgba(255,255,255,0.06)',
            background: 'var(--background)',
          }}
        >
          WATCHLIST
        </div>
        <div
          className="panel-scroll"
          style={{ flex: 1, overflowY: 'auto', minHeight: 0, padding: '12px 20px' }}
        >
        {watchlistLoading ? (
          <div className="space-y-3">
            {[1, 2, 3, 4, 5].map((i) => (
              <div key={i} className="skeleton-line w-full" />
            ))}
          </div>
        ) : watchlistError ? (
          <button onClick={loadWatchlist} className="text-sm text-[var(--accent)] hover:underline">
            {watchlistError}
          </button>
        ) : watchlist.length === 0 ? (
          <p className="text-sm text-[var(--ink-muted)]">No entities monitored yet. Add entities from the Entities page.</p>
        ) : (
          <div>
            {watchlist.map((entity) => (
              <Link
                key={entity.entity_id}
                href={`/dashboard/entities?id=${entity.entity_id}`}
                className="block w-full py-2.5 border-b border-[var(--border)]"
                style={{
                  paddingLeft: '8px',
                  borderLeft: '2px solid transparent',
                  transition: 'all 0.2s ease',
                  textDecoration: 'none',
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.background = 'var(--bg-elevated)';
                  e.currentTarget.style.borderLeft = '2px solid var(--accent)';
                  e.currentTarget.style.transform = 'translateX(2px)';
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.background = 'transparent';
                  e.currentTarget.style.borderLeft = '2px solid transparent';
                  e.currentTarget.style.transform = 'translateX(0)';
                }}
              >
                <div className="flex items-center justify-between">
                  <div className="flex-1 truncate">
                    <span className="text-sm font-medium text-[var(--ink)]">
                      {entity.entity_name}
                    </span>
                    <span style={{
                      display: 'block',
                      fontSize: '10px',
                      fontFamily: 'var(--font-mono)',
                      letterSpacing: '0.08em',
                      color: volumeLabel(entity.article_count_7d).color,
                      marginTop: '2px',
                    }}>
                      {volumeLabel(entity.article_count_7d).label} · {entity.article_count_7d ?? 0} / 7D
                      {entity.volume_trend && entity.volume_trend !== 'stable' && (
                        <span style={{
                          marginLeft: '4px',
                          color: entity.volume_trend === 'rising' ? 'var(--accent)' : 'var(--ink-muted)',
                        }}>
                          {entity.volume_trend === 'rising' ? '↑' : '↓'}
                        </span>
                      )}
                    </span>
                  </div>
                  <span
                    className="font-mono text-sm font-medium ml-3"
                    style={{ color: scoreColor(entity.current_score) }}
                  >
                    {formatScore(entity.current_score)}
                  </span>
                  <span
                    className="font-mono text-sm ml-2"
                    style={{ color: trendColor(entity.trend) }}
                  >
                    {trendChar(entity.trend)}
                  </span>
                </div>
              </Link>
            ))}
          </div>
        )}
        </div>
      </div>

      {/* CENTRE: Intelligence Feed */}
      <div
        className="panel-enter panel-enter-2"
        style={{
          display: 'flex',
          flexDirection: 'column',
          flex: 1,
          height: '100%',
          overflow: 'hidden',
        }}
      >
        <div
          style={{
            flexShrink: 0,
            display: 'flex',
            alignItems: 'baseline',
            justifyContent: 'space-between',
            padding: '16px 24px 10px',
            borderBottom: '1px solid rgba(255,255,255,0.06)',
            background: 'var(--background)',
          }}
        >
          <h2 className="panel-header-text">INTELLIGENCE FEED</h2>
          <span className="label-caps">{today}</span>
        </div>
        <div
          ref={feedRef}
          onScroll={handleFeedScroll}
          className="panel-scroll"
          style={{ flex: 1, overflowY: 'auto', minHeight: 0, padding: '16px 24px' }}
        >
        <div
          style={{
            border: '1px solid var(--border)',
            background: 'var(--bg-surface)',
            padding: '14px 16px',
            marginBottom: 18,
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'baseline', marginBottom: 10 }}>
            <div>
              <div className="panel-header-text" style={{ color: 'var(--ink)' }}>EMERGING SIGNALS</div>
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
            <div className="grid gap-2">
              {emergingItems.map((item) => {
                if (item.kind === 'entity') {
                  const entity = item.entity;
                  return (
                    <div key={`entity-${entity.entity_id}`} className="border-t border-[var(--border)] pt-3">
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
                            <span>{signalTimeAgo(entity.latest_seen_at)}</span>
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center gap-2">
                          <button
                            onClick={() => addEmergingEntity(entity)}
                            disabled={addingSignalId === entity.entity_id}
                            className="border border-[var(--border)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-[0.625rem] tracking-[0.12em] uppercase text-[var(--ink-secondary)] hover:border-[var(--accent)] hover:text-[var(--accent)] disabled:opacity-50 transition-colors"
                          >
                            {addingSignalId === entity.entity_id ? 'Adding' : 'Add'}
                          </button>
                          <Link
                            href={agentPromptHref(`Why is ${entity.name} emerging in recent OpenPulse coverage?`)}
                            className="text-[0.625rem] tracking-[0.12em] uppercase text-[var(--accent)] hover:underline"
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
                  <div key={`topic-${topic.topic}`} className="border-t border-[var(--border)] pt-3">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className="text-sm font-medium text-[var(--ink)]">{topic.label}</div>
                        <p className="text-xs text-[var(--ink-secondary)] mt-1 line-clamp-2">{topic.reason}</p>
                        <div className="flex items-center gap-3 mt-2 text-[0.625rem] tracking-[0.08em] uppercase text-[var(--ink-muted)]">
                          <span>{topic.article_count} articles</span>
                          <span>{topic.source_count} sources</span>
                          <span>{signalTimeAgo(topic.latest_seen_at)}</span>
                        </div>
                      </div>
                      <Link
                        href={agentPromptHref(`Explain the emerging signal around ${topic.label} using OpenPulse evidence.`)}
                        className="shrink-0 text-[0.625rem] tracking-[0.12em] uppercase text-[var(--accent)] hover:underline"
                      >
                        Ask PULSE
                      </Link>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {articlesLoading ? (
          <div className="space-y-6">
            {[1, 2, 3].map((i) => (
              <div key={i} className="space-y-2">
                <div className="skeleton-line w-1/4" />
                <div className="skeleton-line w-3/4" />
                <div className="skeleton-line w-full" />
              </div>
            ))}
          </div>
        ) : articlesError ? (
          <button onClick={() => loadArticles()} className="text-sm text-[var(--accent)] hover:underline">
            {articlesError}
          </button>
        ) : articles.length === 0 ? (
          watchlist.length === 0 ? (
            <div>
              <p className="text-sm text-[var(--ink-muted)]">Add entities to your watchlist to see relevant articles.</p>
              <a href="/dashboard/entities" className="text-sm text-[var(--accent)] hover:underline mt-2 inline-block">
                Go to Entities →
              </a>
            </div>
          ) : (
            <p className="text-sm text-[var(--ink-muted)]">No significant coverage in the last 48 hours.</p>
          )
        ) : (
          <div className="space-y-0">
            {articles.map((article) => (
              <div key={article.id}>
                <div
                  onClick={() =>
                    setExpandedArticle(expandedArticle === article.id ? null : article.id)
                  }
                  style={{
                    padding: '16px 16px',
                    borderBottom: '1px solid var(--border)',
                    borderLeft: '2px solid transparent',
                    cursor: 'pointer',
                    transition: 'all 0.2s ease',
                  }}
                  onMouseEnter={(e) => {
                    e.currentTarget.style.background = 'var(--bg-elevated)';
                    e.currentTarget.style.borderLeft = '2px solid var(--accent)';
                    e.currentTarget.style.transform = 'translateY(-1px)';
                    e.currentTarget.style.boxShadow = '0 2px 8px rgba(0,0,0,0.15)';
                  }}
                  onMouseLeave={(e) => {
                    e.currentTarget.style.background = 'transparent';
                    e.currentTarget.style.borderLeft = '2px solid transparent';
                    e.currentTarget.style.transform = 'translateY(0)';
                    e.currentTarget.style.boxShadow = 'none';
                  }}
                >
                  <span className="label-caps text-[0.625rem]">{article.source_name}</span>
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
                    {article.tags.slice(0, 3).map((tag) => (
                      <span
                        key={tag}
                        className="text-[0.625rem] font-medium tracking-[0.1em] uppercase text-[var(--ink-muted)] border border-[var(--border)] px-1.5 py-0.5"
                        style={{ borderRadius: '2px' }}
                      >
                        {tag}
                      </span>
                    ))}
                    <span
                      className="font-mono text-xs font-medium ml-auto"
                      style={{ color: scoreColor(article.sentiment_score) }}
                    >
                      {formatScore(article.sentiment_score)}
                    </span>
                  </div>
                </div>
                {expandedArticle === article.id && (
                  <div className="bg-[var(--bg-elevated)] px-5 py-4 border-b border-[var(--border)]">
                    <div className="flex items-center gap-4 label-caps text-[0.625rem] mb-2">
                      <span>SOURCE: {article.source_name}</span>
                      <span>PUBLISHED: {article.published_at ? timeAgo(article.published_at) : 'Unknown'}</span>
                      <span>SIGNAL: {article.signal_type}</span>
                    </div>
                    <p className="text-sm text-[var(--ink-secondary)] leading-relaxed">
                      {article.body_preview}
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
      </div>

      {/* RIGHT: Latest YouTube Videos */}
      <div
        className="panel-enter panel-enter-3"
        style={{
          display: 'flex',
          flexDirection: 'column',
          width: '280px',
          minWidth: '280px',
          height: '100%',
          overflow: 'hidden',
          borderLeft: '1px solid rgba(255,255,255,0.08)',
        }}
      >
        <div
          className="panel-header-text"
          style={{
            flexShrink: 0,
            padding: '16px 16px 10px',
            borderBottom: '1px solid rgba(255,255,255,0.06)',
            background: 'var(--background)',
          }}
        >
          LATEST VIDEOS
        </div>
        <div
          className="panel-scroll"
          style={{ flex: 1, overflowY: 'auto', minHeight: 0, padding: '8px 16px' }}
        >
        {ytVideos.length === 0 && (
          <div style={{ fontSize: '11px', color: 'var(--ink-muted)' }}>No videos yet</div>
        )}
        {ytVideos.map((v) => {
          const thumb = getThumb(v);
          return (
            <a
              key={v.id}
              href={v.url || '#'}
              target="_blank"
              rel="noopener noreferrer"
              style={{
                display: 'flex',
                gap: '8px',
                padding: '8px 0',
                borderBottom: '1px solid var(--border)',
                textDecoration: 'none',
              }}
            >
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
                    flexShrink: 0,
                  }}
                />
              ) : (
                <div style={{
                  width: '80px',
                  height: '50px',
                  background: 'var(--bg-elevated)',
                  flexShrink: 0,
                  borderRadius: '2px',
                }} />
              )}
              <div style={{ minWidth: 0, flex: 1 }}>
                <div style={{
                  fontSize: '11px',
                  color: 'var(--ink)',
                  lineHeight: 1.35,
                  display: '-webkit-box',
                  WebkitLineClamp: 2,
                  WebkitBoxOrient: 'vertical' as const,
                  overflow: 'hidden',
                }}>
                  {v.title}
                </div>
                <div style={{
                  fontSize: '9px',
                  letterSpacing: '0.08em',
                  color: 'var(--ink-muted)',
                  fontFamily: 'var(--font-mono)',
                  marginTop: '2px',
                }}>
                  {v.source_name}
                </div>
              </div>
            </a>
          );
        })}
        </div>
      </div>
      </div>
    </div>
  );
}
