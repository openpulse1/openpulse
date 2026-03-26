'use client';

import { useEffect, useState } from 'react';
import { SentimentBadge } from '@/components/dashboard/SentimentBadge';
import { TrendArrow } from '@/components/dashboard/TrendArrow';
import { Sparkline } from '@/components/dashboard/Sparkline';
import { SkeletonCard } from '@/components/dashboard/SkeletonCard';
import { Filter, AlertTriangle, Shield } from 'lucide-react';

interface WatchlistEntity {
  entity_id: string;
  entity_name: string;
  weighted_score: number;
  trend: 'rising' | 'falling' | 'stable';
  top_sources: string[];
  score_history?: number[];
}

interface ArticleItem {
  id: string;
  title: string;
  source_name: string;
  published_at: string | null;
  sentiment_score: number;
  signal_type: string;
  body_preview: string;
  tags: string[];
}

interface AlertItem {
  id: string;
  severity: string;
  entity_name: string;
  condition_type: string;
  description: string;
  triggered_at: string;
}

function timeAgo(dateStr: string | null): string {
  if (!dateStr) return '';
  const ms = Date.now() - new Date(dateStr).getTime();
  const mins = Math.floor(ms / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

function signalColor(type: string): string {
  switch (type) {
    case 'BULLISH SENTIMENT': return 'text-[var(--positive)] bg-[var(--positive-bg)]';
    case 'CAUTIONARY SIGNAL': return 'text-[var(--warning)] bg-[var(--warning-bg)]';
    case 'CRITICAL ALERT': return 'text-[var(--negative)] bg-[var(--negative-bg)]';
    default: return 'text-[var(--accent)] bg-[var(--accent-glow)]';
  }
}

function sentimentBorderColor(score: number): string {
  if (score > 0.3) return 'border-l-[var(--positive)]';
  if (score < -0.3) return 'border-l-[var(--negative)]';
  if (score < 0) return 'border-l-[var(--warning)]';
  return 'border-l-[var(--accent)]';
}

function severityStyle(severity: string): { header: string; border: string } {
  switch (severity) {
    case 'critical': return { header: 'text-[var(--negative)]', border: 'border-l-[var(--negative)]' };
    case 'high': return { header: 'text-[var(--warning)]', border: 'border-l-[var(--warning)]' };
    default: return { header: 'text-[var(--accent)]', border: 'border-l-[var(--accent)]' };
  }
}

export default function CommandCenter() {
  const [watchlist, setWatchlist] = useState<WatchlistEntity[]>([]);
  const [articles, setArticles] = useState<ArticleItem[]>([]);
  const [alerts, setAlerts] = useState<AlertItem[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    async function load() {
      try {
        const [wRes, aRes, alRes] = await Promise.all([
          fetch('/api/dashboard/watchlist'),
          fetch('/api/dashboard/articles'),
          fetch('/api/dashboard/alerts'),
        ]);
        if (wRes.ok) {
          const d = await wRes.json();
          setWatchlist(d.watchlist ?? []);
        }
        if (aRes.ok) {
          const d = await aRes.json();
          setArticles(d.articles ?? []);
        }
        if (alRes.ok) {
          const d = await alRes.json();
          setAlerts(d.alerts ?? []);
        }
      } catch {
        // Fail silently per panel
      } finally {
        setLoading(false);
      }
    }
    load();
  }, []);

  return (
    <div className="grid grid-cols-[260px_1fr_260px] gap-4 min-h-[calc(100vh-80px)] max-[1024px]:grid-cols-1">
      {/* LEFT: Active Watchlist */}
      <div className="space-y-2">
        <div className="flex items-center justify-between px-1">
          <h2 className="font-display text-xs font-semibold tracking-widest text-[var(--text-secondary)] uppercase">
            Active Watchlist
          </h2>
          <Filter size={12} className="text-[var(--text-muted)]" />
        </div>
        {loading ? (
          Array.from({ length: 5 }).map((_, i) => <SkeletonCard key={i} lines={2} />)
        ) : watchlist.length === 0 ? (
          <p className="text-sm text-[var(--text-muted)] px-2">No entities in watchlist</p>
        ) : (
          watchlist.map((entity, i) => (
            <div
              key={entity.entity_id}
              className="group rounded-lg p-3 bg-[var(--bg-card)] border border-[var(--border)] hover:border-l-2 hover:border-l-[var(--accent)] transition-all duration-200 cursor-pointer animate-fade-up"
              style={{ animationDelay: `${i * 50}ms` }}
            >
              <div className="flex items-center justify-between">
                <span className="text-sm font-medium text-[var(--text-primary)]">{entity.entity_name}</span>
                <SentimentBadge score={entity.weighted_score} size="sm" />
              </div>
              <div className="flex items-center justify-between mt-1.5">
                <div className="flex items-center gap-1.5">
                  <TrendArrow trend={entity.trend} />
                  <span className="text-[10px] text-[var(--text-muted)] uppercase tracking-wide font-display">
                    {entity.top_sources.length} SOURCES
                  </span>
                </div>
                <Sparkline
                  data={entity.score_history ?? [0.3, 0.5, 0.4, 0.6, 0.5, 0.7, entity.weighted_score]}
                  color={entity.weighted_score > 0 ? 'var(--positive)' : 'var(--negative)'}
                />
              </div>
            </div>
          ))
        )}
      </div>

      {/* CENTER: Live Narrative Feed */}
      <div className="space-y-2">
        <div className="flex items-center gap-2 px-1">
          <h2 className="font-display text-xs font-semibold tracking-widest text-[var(--text-secondary)] uppercase">
            Live Narrative Feed
          </h2>
          <span className="flex items-center gap-1 text-[10px] text-[var(--positive)]">
            <span className="w-1.5 h-1.5 rounded-full bg-[var(--positive)] animate-pulse-dot" />
            STREAMING
          </span>
        </div>
        {loading ? (
          Array.from({ length: 4 }).map((_, i) => <SkeletonCard key={i} lines={4} />)
        ) : articles.length === 0 ? (
          <p className="text-sm text-[var(--text-muted)] px-2">No recent articles</p>
        ) : (
          articles.map((article, i) => (
            <div
              key={article.id}
              className={`rounded-lg p-4 bg-[var(--bg-card)] border border-[var(--border)] border-l-2 ${sentimentBorderColor(article.sentiment_score)} animate-fade-up`}
              style={{ animationDelay: `${i * 50}ms` }}
            >
              <div className="flex items-center justify-between mb-2">
                <span className="text-[10px] font-display font-semibold tracking-wider text-[var(--text-muted)] uppercase">
                  {article.source_name}
                </span>
                <span className="text-[10px] text-[var(--text-muted)]" style={{ fontFamily: 'var(--font-jetbrains-mono)' }}>
                  {timeAgo(article.published_at)}
                </span>
              </div>
              <span className={`inline-block text-[9px] font-display font-semibold tracking-widest uppercase px-2 py-0.5 rounded-full mb-2 ${signalColor(article.signal_type)}`}>
                {article.signal_type}
              </span>
              <h3 className="text-sm font-medium text-[var(--text-primary)] mb-1 line-clamp-2">
                {article.title}
              </h3>
              <p className="text-xs text-[var(--text-secondary)] line-clamp-3 mb-2">
                {article.body_preview}
              </p>
              {article.tags.length > 0 && (
                <p className="text-[10px] text-[var(--text-muted)] font-display tracking-wider uppercase">
                  TAGS: {article.tags.map((t) => `#${t}`).join(' ')}
                </p>
              )}
            </div>
          ))
        )}
      </div>

      {/* RIGHT: Priority Stream */}
      <div className="space-y-2">
        <div className="flex items-center justify-between px-1">
          <h2 className="font-display text-xs font-semibold tracking-widest text-[var(--text-secondary)] uppercase">
            Priority Stream
          </h2>
          {alerts.length > 0 && (
            <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-[var(--negative-bg)] text-[var(--negative)]" style={{ fontFamily: 'var(--font-jetbrains-mono)' }}>
              {alerts.length}
            </span>
          )}
        </div>
        {loading ? (
          Array.from({ length: 3 }).map((_, i) => <SkeletonCard key={i} lines={3} />)
        ) : alerts.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-12 text-[var(--text-muted)]">
            <Shield size={32} className="text-[var(--accent)] mb-3 opacity-40" />
            <p className="text-sm">No active alerts</p>
          </div>
        ) : (
          alerts.map((alert, i) => {
            const style = severityStyle(alert.severity);
            return (
              <div
                key={alert.id}
                className={`rounded-lg p-3 bg-[var(--bg-card)] border border-[var(--border)] border-l-2 ${style.border} animate-slide-in-right`}
                style={{ animationDelay: `${i * 80}ms` }}
              >
                <div className="flex items-center justify-between mb-1">
                  <div className="flex items-center gap-1.5">
                    <AlertTriangle size={10} className={style.header} />
                    <span className={`text-[10px] font-display font-semibold tracking-widest uppercase ${style.header}`}>
                      {alert.severity === 'critical' ? 'CRITICAL ALERT' : alert.severity === 'high' ? 'WARNING' : 'INFORMATION'}
                    </span>
                  </div>
                  <span className="text-[10px] text-[var(--text-muted)]" style={{ fontFamily: 'var(--font-jetbrains-mono)' }}>
                    {timeAgo(alert.triggered_at)}
                  </span>
                </div>
                <p className="text-xs text-[var(--text-primary)] mb-1">
                  {alert.entity_name}: {alert.condition_type.replace(/_/g, ' ')}
                </p>
                <p className="text-[11px] text-[var(--text-muted)]">{alert.description}</p>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
