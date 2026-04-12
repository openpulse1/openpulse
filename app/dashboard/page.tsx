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
}

interface DashboardMetrics {
  articles_24h: number;
  articles_7d: number;
  active_shifts: number;
  youtube_videos_24h: number;
  active_feed_count: number;
}

interface YouTubeVideo {
  id: string;
  title: string;
  url: string | null;
  source_name: string;
  published_at: string;
  thumbnail: string | null;
  sentiment_score: number;
}

interface AlertEvent {
  id: string;
  severity: string;
  entity_name: string;
  condition_type: string;
  description: string;
  triggered_at: string;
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
  const [youtubeVideos, setYoutubeVideos] = useState<YouTubeVideo[]>([]);
  const [youtubeLoading, setYoutubeLoading] = useState(true);
  const [metrics, setMetrics] = useState<DashboardMetrics | null>(null);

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
      setArticles((prev) => [...prev, ...mapArticles(more || [])]);
      setHasMoreArticles(hasMore);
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

  const loadYoutube = async () => {
    setYoutubeLoading(true);
    try {
      const res = await fetch('/api/dashboard/articles?platforms=youtube&page=1');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const { articles: data } = await res.json();
      const mapped: YouTubeVideo[] = (data || []).map((a: Record<string, unknown>) => {
        const mentions = Array.isArray(a.entity_mentions)
          ? a.entity_mentions as Array<{ sentiment_score: number }>
          : [];
        const avg = mentions.length > 0
          ? mentions.reduce((sum, m) => sum + (m.sentiment_score || 0), 0) / mentions.length
          : 0;
        const meta = (a.metadata as Record<string, unknown>) || {};
        return {
          id: a.id as string,
          title: (a.title as string) || '',
          url: (a.url as string) || null,
          source_name: (a.source_name as string) || 'YouTube',
          published_at: a.published_at as string,
          thumbnail: (meta.thumbnail as string) || null,
          sentiment_score: Math.round(avg * 100) / 100,
        };
      });
      setYoutubeVideos(mapped);
    } catch (err) {
      console.error('YouTube fetch failed:', err);
    }
    setYoutubeLoading(false);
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

  useEffect(() => {
    const init = async () => {
      await loadWatchlist();
      loadArticles();
      loadAlerts();
      loadYoutube();
      loadMetrics();
    };
    init();
  }, []);

  const loadMoreRef = useRef(loadMoreArticles);
  loadMoreRef.current = loadMoreArticles;

  useEffect(() => {
    const sentinel = document.getElementById('articles-sentinel');
    if (!sentinel) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries[0].isIntersecting) loadMoreRef.current();
    }, { threshold: 0.1 });
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [articlesPage, hasMoreArticles, loadingMoreArticles]);

  const today = new Date().toLocaleDateString('en-ZA', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });

  return (
    <div className="grid grid-cols-[260px_1fr_280px] gap-0 -mx-8 -mt-6 min-h-[calc(100vh-3rem)]">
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
      `}</style>
      {/* LEFT: Watchlist */}
      <div className="border-r border-[var(--border)] px-5 pt-6 panel-enter panel-enter-1">
        <h2 className="label-caps mb-4">WATCHLIST</h2>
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
          <p className="text-sm text-[var(--ink-muted)]">No entities monitored yet. Add entities from the Alerts screen.</p>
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

      {/* CENTRE: Intelligence Feed */}
      <div className="px-6 pt-6 overflow-y-auto panel-enter panel-enter-2" style={{ maxHeight: 'calc(100vh - 3rem)' }}>
        <div className="flex items-baseline justify-between mb-4">
          <h2 className="label-caps">INTELLIGENCE FEED</h2>
          <span className="label-caps">{today}</span>
        </div>

        {/* Metrics bar */}
        {metrics && (
          <div style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(5, 1fr)',
            gap: '12px',
            padding: '12px 0',
            borderTop: '1px solid var(--border)',
            borderBottom: '1px solid var(--border)',
            marginBottom: '20px',
          }}>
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
              <a href="/dashboard/alerts" className="text-sm text-[var(--accent)] hover:underline mt-2 inline-block">
                Go to Alerts & Watchlist →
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
            <div id="articles-sentinel" style={{ height: '20px' }} />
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

      {/* RIGHT: Entity Risk */}
      <div className="border-l border-[var(--border)] px-5 pt-6 overflow-y-auto panel-enter panel-enter-3" style={{ maxHeight: 'calc(100vh - 3rem)' }}>
        <h2 className="label-caps mb-4">ENTITY RISK</h2>
        {watchlistLoading ? (
          <div className="space-y-3">
            {[1, 2, 3].map((i) => (
              <div key={i} className="skeleton-line w-full" />
            ))}
          </div>
        ) : watchlist.length === 0 ? (
          <p className="text-sm text-[var(--ink-muted)]">
            Add entities to your watchlist to see risk scores.
          </p>
        ) : (
          <div>
            {watchlist.map((entity) => {
              const score = entity.current_score;
              const risk = getRiskLevel(score);
              return (
                <Link
                  key={entity.entity_id}
                  href={`/dashboard/entities?id=${entity.entity_id}`}
                  style={{
                    display: 'block',
                    padding: '12px 12px',
                    borderBottom: '1px solid var(--border)',
                    borderLeft: '2px solid transparent',
                    cursor: 'pointer',
                    transition: 'all 0.2s ease',
                    textDecoration: 'none',
                  }}
                  onMouseEnter={(e) => {
                    setHoveredEntityId(entity.entity_id);
                    e.currentTarget.style.background = 'var(--bg-elevated)';
                    e.currentTarget.style.borderLeft = '2px solid var(--accent)';
                    e.currentTarget.style.paddingLeft = '10px';
                    e.currentTarget.style.transform = 'translateX(2px)';
                  }}
                  onMouseLeave={(e) => {
                    setHoveredEntityId(null);
                    e.currentTarget.style.background = 'transparent';
                    e.currentTarget.style.borderLeft = '2px solid transparent';
                    e.currentTarget.style.paddingLeft = '12px';
                    e.currentTarget.style.transform = 'translateX(0)';
                  }}
                >
                  <div style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'flex-start',
                    marginBottom: '6px',
                  }}>
                    <span style={{
                      fontSize: '13px',
                      fontWeight: 500,
                      color: 'var(--ink)',
                    }}>
                      {entity.entity_name}
                    </span>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                      <span style={{
                        fontSize: '10px',
                        letterSpacing: '0.1em',
                        color: risk.color,
                        fontFamily: 'var(--font-mono)',
                      }}>
                        {risk.label}
                      </span>
                      <span style={{
                        opacity: hoveredEntityId === entity.entity_id ? 1 : 0,
                        transition: 'opacity 0.15s ease',
                        color: 'var(--accent)',
                        fontSize: '12px',
                        fontFamily: 'var(--font-mono)',
                      }}>→</span>
                    </div>
                  </div>
                  <div style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '8px',
                  }}>
                    <div style={{
                      flex: 1,
                      height: '3px',
                      background: 'var(--border)',
                      borderRadius: '2px',
                      overflow: 'hidden',
                    }}>
                      <div style={{
                        height: '100%',
                        width: `${Math.min(100, Math.abs(score ?? 0) * 100)}%`,
                        background: risk.color,
                        transition: 'width 0.6s ease',
                      }} />
                    </div>
                    <span style={{
                      fontSize: '12px',
                      fontFamily: 'var(--font-mono)',
                      color: risk.color,
                      minWidth: '40px',
                      textAlign: 'right' as const,
                    }}>
                      {formatScore(score)}
                    </span>
                  </div>
                </Link>
              );
            })}

            {/* Recent Alerts — compact */}
            <div style={{ marginTop: '16px', paddingTop: '16px', borderTop: '1px solid var(--border)' }}>
              <h3 className="label-caps mb-3" style={{ fontSize: '0.5625rem' }}>RECENT ALERTS</h3>
              {alertsLoading ? (
                <div className="skeleton-line w-full" />
              ) : alertsError ? (
                <p style={{ fontSize: '11px', color: 'var(--ink-muted)' }}>Alerts unavailable</p>
              ) : alerts.length === 0 ? (
                <p style={{ fontSize: '11px', color: 'var(--ink-muted)' }}>No recent alerts</p>
              ) : (
                alerts.slice(0, 3).map((alert) => (
                  <div key={alert.id} style={{
                    padding: '6px 0',
                    borderBottom: '1px solid var(--border)',
                  }}>
                    <p style={{ fontSize: '12px', color: 'var(--ink)', fontWeight: 500 }}>
                      {alert.entity_name}
                    </p>
                    <p style={{ fontSize: '11px', color: 'var(--ink-muted)' }}>
                      {alert.condition_type.replace(/_/g, ' ')} · {timeAgo(alert.triggered_at)}
                    </p>
                  </div>
                ))
              )}
            </div>

            {/* YouTube — recent SA political videos */}
            <div style={{ marginTop: '20px', paddingTop: '16px', borderTop: '1px solid var(--border)' }}>
              <h3 className="label-caps mb-3" style={{ fontSize: '0.5625rem' }}>YOUTUBE · SA POLITICS</h3>
              {youtubeLoading ? (
                <div className="skeleton-line w-full" />
              ) : youtubeVideos.length === 0 ? (
                <p style={{ fontSize: '11px', color: 'var(--ink-muted)' }}>No videos yet</p>
              ) : (
                youtubeVideos.slice(0, 5).map((v) => (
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
                    {v.thumbnail ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img
                        src={v.thumbnail}
                        alt=""
                        style={{
                          width: '56px',
                          height: '42px',
                          objectFit: 'cover',
                          borderRadius: '2px',
                          flexShrink: 0,
                        }}
                      />
                    ) : (
                      <div style={{
                        width: '56px',
                        height: '42px',
                        background: 'var(--bg-elevated)',
                        flexShrink: 0,
                      }} />
                    )}
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <p style={{
                        fontSize: '11px',
                        color: 'var(--ink)',
                        lineHeight: 1.35,
                        display: '-webkit-box',
                        WebkitLineClamp: 2,
                        WebkitBoxOrient: 'vertical' as const,
                        overflow: 'hidden',
                        margin: 0,
                      }}>
                        {v.title}
                      </p>
                      <p style={{
                        fontSize: '9px',
                        letterSpacing: '0.08em',
                        color: 'var(--ink-muted)',
                        fontFamily: 'var(--font-mono)',
                        marginTop: '2px',
                      }}>
                        {v.source_name} · {timeAgo(v.published_at)}
                      </p>
                    </div>
                  </a>
                ))
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
