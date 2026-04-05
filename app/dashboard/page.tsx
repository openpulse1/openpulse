'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';

interface WatchlistEntity {
  entity_id: string;
  entity_name: string;
  current_score: number | null;
  trend: 'rising' | 'falling' | 'stable';
}

interface Article {
  id: string;
  title: string;
  source_name: string;
  published_at: string;
  sentiment_score: number;
  signal_type: string;
  body_preview: string;
  tags: string[];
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

  const loadArticles = async (entityIds: string[] = []) => {
    setArticlesLoading(true);
    setArticlesError(null);
    try {
      const url = entityIds.length > 0
        ? `/api/dashboard/articles?entity_ids=${entityIds.join(',')}`
        : '/api/dashboard/articles';
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const mapped = (data || []).map((a: Record<string, unknown>) => {
        const mentions = Array.isArray(a.entity_mentions) ? a.entity_mentions as Array<{ sentiment_score: number }> : [];
        const avg = mentions.length > 0
          ? mentions.reduce((sum, m) => sum + (m.sentiment_score || 0), 0) / mentions.length
          : 0;
        return {
          id: a.id as string,
          title: (a.title as string) || '',
          source_name: (a.source_name as string) || 'Unknown',
          published_at: a.published_at as string,
          sentiment_score: Math.round(avg * 100) / 100,
          signal_type: classifySignal(avg),
          body_preview: '',
          tags: [] as string[],
        };
      });
      setArticles(mapped);
    } catch (err) {
      console.error('Articles fetch error:', err);
      setArticlesError('Failed to load. Refresh to retry.');
    }
    setArticlesLoading(false);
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
      const entityIds = await loadWatchlist();
      loadArticles(entityIds);
      loadAlerts();
    };
    init();
  }, []);

  const today = new Date().toLocaleDateString('en-ZA', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });

  return (
    <div className="grid grid-cols-[260px_1fr_280px] gap-0 -mx-8 -mt-6 min-h-[calc(100vh-3rem)]">
      {/* LEFT: Watchlist */}
      <div className="border-r border-[var(--border)] px-5 pt-6">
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
              <button
                key={entity.entity_id}
                onClick={() => router.push(`/dashboard/entities?id=${entity.entity_id}`)}
                className="w-full flex items-center justify-between py-2.5 border-b border-[var(--border)] hover:bg-[var(--bg-elevated)] transition-colors text-left px-1"
              >
                <span className="text-sm font-medium text-[var(--ink)] truncate flex-1">
                  {entity.entity_name}
                </span>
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
              </button>
            ))}
          </div>
        )}
      </div>

      {/* CENTRE: Intelligence Feed */}
      <div className="px-6 pt-6 overflow-y-auto" style={{ maxHeight: 'calc(100vh - 3rem)' }}>
        <div className="flex items-baseline justify-between mb-6">
          <h2 className="label-caps">INTELLIGENCE FEED</h2>
          <span className="label-caps">{today}</span>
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
                <button
                  onClick={() =>
                    setExpandedArticle(expandedArticle === article.id ? null : article.id)
                  }
                  className={`w-full text-left py-4 border-b border-[var(--border)] hover:bg-[var(--bg-elevated)] transition-colors pl-4 ${borderClass(article.sentiment_score)}`}
                >
                  <span className="label-caps text-[0.625rem]">{article.source_name}</span>
                  <h3 className="font-display text-base font-medium text-[var(--ink)] mt-1 leading-snug line-clamp-2">
                    {article.title}
                  </h3>
                  <p className="text-sm text-[var(--ink-secondary)] mt-1.5 leading-relaxed line-clamp-3">
                    {article.body_preview}
                  </p>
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
                </button>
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
          </div>
        )}
      </div>

      {/* RIGHT: Entity Risk */}
      <div className="border-l border-[var(--border)] px-5 pt-6 overflow-y-auto" style={{ maxHeight: 'calc(100vh - 3rem)' }}>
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
                <div key={entity.entity_id} style={{
                  padding: '12px 0',
                  borderBottom: '1px solid var(--border)',
                }}>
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
                    <span style={{
                      fontSize: '10px',
                      letterSpacing: '0.1em',
                      color: risk.color,
                      fontFamily: 'var(--font-mono)',
                    }}>
                      {risk.label}
                    </span>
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
                </div>
              );
            })}

            {/* Recent Alerts — compact */}
            <div style={{ marginTop: '16px', paddingTop: '16px', borderTop: '1px solid var(--border)' }}>
              <h3 className="label-caps mb-3" style={{ fontSize: '0.5625rem' }}>RECENT ALERTS</h3>
              {alertsLoading ? (
                <div className="skeleton-line w-full" />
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
          </div>
        )}
      </div>
    </div>
  );
}
