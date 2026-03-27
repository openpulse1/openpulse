'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';

interface WatchlistEntity {
  entity_id: string;
  entity_name: string;
  weighted_score: number;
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

function formatScore(score: number): string {
  const sign = score > 0 ? '+' : '';
  return `${sign}${score.toFixed(2)}`;
}

function scoreColor(score: number): string {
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

export default function CommandCenter() {
  const router = useRouter();
  const [watchlist, setWatchlist] = useState<WatchlistEntity[]>([]);
  const [articles, setArticles] = useState<Article[]>([]);
  const [alerts, setAlerts] = useState<AlertEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [expandedArticle, setExpandedArticle] = useState<string | null>(null);

  const loadData = () => {
    setLoading(true);
    setError(false);
    Promise.all([
      fetch('/api/dashboard/watchlist').then((r) => r.json()),
      fetch('/api/dashboard/articles').then((r) => r.json()),
      fetch('/api/dashboard/alerts').then((r) => r.json()),
    ]).then(([wl, art, al]) => {
      const entities = wl.watchlist ?? [];
      if (entities.length === 0) {
        router.replace('/dashboard/onboarding');
        return;
      }
      setWatchlist(entities);
      setArticles(art.articles ?? []);
      setAlerts(al.alerts ?? []);
      setLoading(false);
    }).catch(() => {
      setError(true);
      setLoading(false);
    });
  };

  useEffect(() => { loadData(); }, []);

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
        {loading ? (
          <div className="space-y-3">
            {[1, 2, 3, 4, 5].map((i) => (
              <div key={i} className="skeleton-line w-full" />
            ))}
          </div>
        ) : error ? (
          <button onClick={loadData} className="text-sm text-[var(--accent)] hover:underline">
            Failed to load — click to retry
          </button>
        ) : watchlist.length === 0 ? (
          <p className="text-sm text-[var(--ink-muted)]">No entities monitored. Add entities from the Alerts screen.</p>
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
                  style={{ color: scoreColor(entity.weighted_score) }}
                >
                  {formatScore(entity.weighted_score)}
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
        {loading ? (
          <div className="space-y-6">
            {[1, 2, 3].map((i) => (
              <div key={i} className="space-y-2">
                <div className="skeleton-line w-1/4" />
                <div className="skeleton-line w-3/4" />
                <div className="skeleton-line w-full" />
              </div>
            ))}
          </div>
        ) : articles.length === 0 ? (
          <p className="text-sm text-[var(--ink-muted)]">No significant coverage in the last 48 hours.</p>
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

      {/* RIGHT: Priority Alerts */}
      <div className="border-l border-[var(--border)] px-5 pt-6">
        <h2 className="label-caps mb-4">PRIORITY ALERTS</h2>
        {loading ? (
          <div className="space-y-3">
            {[1, 2].map((i) => (
              <div key={i} className="skeleton-line w-full" />
            ))}
          </div>
        ) : alerts.length === 0 ? (
          <p className="text-sm text-[var(--ink-muted)]">No alerts configured. Add entities to create alerts.</p>
        ) : (
          <div>
            {alerts.map((alert) => (
              <div
                key={alert.id}
                className="py-3 border-b border-[var(--border)]"
              >
                <span
                  className="label-caps text-[0.625rem] font-medium"
                  style={{ color: severityColor(alert.severity) }}
                >
                  {severityLabel(alert.severity)}
                </span>
                <p className="text-sm font-medium text-[var(--ink)] mt-1">
                  {alert.entity_name}
                </p>
                <p className="text-xs text-[var(--ink-secondary)] mt-0.5">
                  {alert.description}
                </p>
                <span className="text-[0.625rem] text-[var(--ink-muted)] mt-1 block">
                  {timeAgo(alert.triggered_at)}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
