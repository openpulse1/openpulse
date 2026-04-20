'use client';

import { useEffect, useState } from 'react';
import { useSearchParams, useRouter } from 'next/navigation';
import {
  LineChart,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
  ReferenceLine,
} from 'recharts';
import { cleanNarrativeLabel } from '@/lib/utils/narratives';

interface WatchlistEntity {
  entity_id: string;
  entity_name: string;
  entity_type?: string;
  current_score: number | null;
  trend: 'rising' | 'falling' | 'stable';
  last_updated: string | null;
}

interface SentimentPoint {
  date: string;
  score: number;
}

interface Narrative {
  id: string;
  label: string;
  type: string;
  magnitude: number;
  detected_at: string;
  source_count: number;
}

interface TopArticle {
  id: string;
  title: string;
  source: string;
  published_at: string;
  sentiment: number;
  url: string | null;
}

interface EntityDetail {
  entity: { id: string; name: string; type: string };
  sentiment_history: SentimentPoint[];
  narratives: Narrative[];
  top_articles: TopArticle[];
  current_score: number;
  trend: string;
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
  return 'var(--ink-muted)';
}

function narrativeTypeColor(type: string): string {
  if (type.includes('negative') || type.includes('decline')) return 'var(--negative)';
  if (type.includes('positive') || type.includes('recovery')) return 'var(--positive)';
  return 'var(--warning)';
}

function narrativeTypeBadge(type: string): string {
  if (type.includes('negative') || type.includes('decline')) return 'NEGATIVE';
  if (type.includes('positive') || type.includes('recovery')) return 'POSITIVE';
  return 'EMERGING';
}

function timeAgo(dateStr: string): string {
  const diff = Date.now() - new Date(dateStr).getTime();
  const hours = Math.floor(diff / (1000 * 60 * 60));
  if (hours < 1) return 'just now';
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days === 1) return '1 day ago';
  return `${days} days ago`;
}

export default function EntitiesPage() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const idParam = searchParams.get('id');

  const [selectedEntityId, setSelectedEntityId] = useState<string | null>(null);
  const [watchlist, setWatchlist] = useState<WatchlistEntity[]>([]);
  const [detail, setDetail] = useState<EntityDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState(false);

  useEffect(() => {
    if (idParam) setSelectedEntityId(idParam);
  }, [idParam]);

  const loadWatchlist = () => {
    setLoading(true);
    setError(false);
    fetch('/api/dashboard/watchlist')
      .then((r) => r.json())
      .then((data) => {
        setWatchlist(data.watchlist ?? []);
        setLoading(false);
      })
      .catch(() => {
        setError(true);
        setLoading(false);
      });
  };

  useEffect(() => { loadWatchlist(); }, []);

  useEffect(() => {
    if (!selectedEntityId) {
      setDetail(null);
      return;
    }
    setDetailLoading(true);
    setDetailError(false);
    fetch(`/api/dashboard/entity/${selectedEntityId}`)
      .then((r) => {
        if (!r.ok) throw new Error('Failed');
        return r.json();
      })
      .then((data) => {
        setDetail(data);
        setDetailLoading(false);
      })
      .catch(() => {
        setDetailError(true);
        setDetailLoading(false);
      });
  }, [selectedEntityId]);

  if (error) {
    return (
      <div style={{ height: 'calc(100vh - 64px)', overflowY: 'auto' }} className="panel-scroll">
        <div className="pt-6">
          <button onClick={loadWatchlist} className="text-sm text-[var(--accent)] hover:underline">
            Failed to load — click to retry
          </button>
        </div>
      </div>
    );
  }

  if (loading) {
    return (
      <div style={{ height: 'calc(100vh - 64px)', overflowY: 'auto' }} className="panel-scroll">
        <div className="space-y-3 pt-6">
          {[1, 2, 3, 4].map((i) => <div key={i} className="skeleton-line w-1/2" />)}
        </div>
      </div>
    );
  }

  // STATE A — Entity list
  if (!selectedEntityId) {
    return (
      <div style={{ height: 'calc(100vh - 64px)', overflowY: 'auto' }} className="panel-scroll">
      <div>
        <h1 className="font-display text-2xl font-semibold text-[var(--ink)] mb-1">Entities</h1>
        <p className="text-sm text-[var(--ink-muted)] mb-6">
          {watchlist.length} entities tracked. Select one for detailed analysis.
        </p>
        <div>
          <div className="flex items-center border-b border-[var(--border-strong)] pb-2 mb-0">
            <span className="label-caps flex-1">ENTITY</span>
            <span className="label-caps w-24 text-right">SCORE</span>
            <span className="label-caps w-16 text-right">TREND</span>
          </div>
          {watchlist.map((entity) => (
            <button
              key={entity.entity_id}
              onClick={() => {
                setSelectedEntityId(entity.entity_id);
                router.push('/dashboard/entities?id=' + entity.entity_id);
              }}
              className="w-full flex items-center py-3 border-b border-[var(--border)] hover:bg-[var(--bg-elevated)] transition-colors text-left cursor-pointer"
            >
              <span className="flex-1">
                <span className="text-sm font-medium text-[var(--ink)]">{entity.entity_name}</span>
                {entity.entity_type && (
                  <span className="label-caps text-[0.5625rem] ml-2">{entity.entity_type.replace(/_/g, ' ')}</span>
                )}
              </span>
              <span
                className="font-mono text-sm w-24 text-right"
                style={{ color: scoreColor(entity.current_score) }}
              >
                {formatScore(entity.current_score)}
              </span>
              <span
                className="font-mono text-sm w-16 text-right"
                style={{ color: trendColor(entity.trend) }}
              >
                {trendChar(entity.trend)}
              </span>
            </button>
          ))}
          {watchlist.length === 0 && (
            <p className="text-sm text-[var(--ink-muted)] py-6">No entities on watchlist. Add entities from the Alerts page.</p>
          )}
        </div>
      </div>
      </div>
    );
  }

  // STATE B — Entity detail
  if (detailLoading) {
    return (
      <div style={{ height: 'calc(100vh - 64px)', overflowY: 'auto' }} className="panel-scroll">
        <div className="space-y-3 pt-6">
          {[1, 2, 3].map((i) => <div key={i} className="skeleton-line w-2/3" />)}
        </div>
      </div>
    );
  }

  if (detailError || !detail) {
    return (
      <div style={{ height: 'calc(100vh - 64px)', overflowY: 'auto' }} className="panel-scroll">
        <div className="pt-6">
          <button
            onClick={() => {
              setSelectedEntityId(null);
              router.push('/dashboard/entities');
            }}
            className="text-sm text-[var(--ink-muted)] hover:text-[var(--ink)] mb-4 block tracking-[0.08em]"
          >
            ← ALL ENTITIES
          </button>
          <p className="text-sm text-[var(--accent)]">Failed to load entity data. The entity may not exist.</p>
        </div>
      </div>
    );
  }

  return (
    <div style={{ height: 'calc(100vh - 64px)', overflowY: 'auto' }} className="panel-scroll">
    <div>
      <button
        onClick={() => {
          setSelectedEntityId(null);
          router.push('/dashboard/entities');
        }}
        className="text-sm text-[var(--ink-muted)] hover:text-[var(--ink)] mb-4 block tracking-[0.08em]"
      >
        ← ALL ENTITIES
      </button>

      {/* Header */}
      <div className="flex items-start justify-between mb-8">
        <div>
          <h1 className="font-display text-3xl font-bold text-[var(--ink)]">{detail.entity.name}</h1>
          <span className="label-caps mt-1 block">{detail.entity.type.replace(/_/g, ' ')}</span>
        </div>
        <div className="text-right">
          <span
            className="font-mono text-3xl font-medium"
            style={{ color: scoreColor(detail.current_score) }}
          >
            {formatScore(detail.current_score)}
          </span>
          <span
            className="block font-mono text-sm mt-1"
            style={{ color: trendColor(detail.trend) }}
          >
            {trendChar(detail.trend)} {detail.trend}
          </span>
        </div>
      </div>

      <hr className="border-[var(--border)] mb-6" />

      {/* 30-day chart */}
      <div className="mb-8">
        <h2 className="label-caps mb-4">30-DAY SENTIMENT</h2>
        {detail.sentiment_history.length < 2 ? (
          <div className="bg-[var(--bg-surface)] border border-[var(--border)] p-6">
            <p className="text-sm text-[var(--ink-muted)]">
              Sentiment tracking began recently.
              Check back after the next pipeline run.
            </p>
            {detail.sentiment_history.length === 1 && (
              <p className="font-mono text-sm text-[var(--ink-secondary)] mt-2">
                Latest score: {detail.sentiment_history[0].score.toFixed(2)} ({detail.sentiment_history[0].date})
              </p>
            )}
          </div>
        ) : (
          <div className="bg-[var(--bg-surface)] border border-[var(--border)] p-4" style={{ height: 280 }}>
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={detail.sentiment_history} margin={{ top: 10, right: 10, bottom: 0, left: -20 }}>
                <CartesianGrid stroke="var(--border)" strokeDasharray="3 3" />
                <XAxis
                  dataKey="date"
                  tick={{ fontSize: 10, fill: 'var(--ink-muted)', fontFamily: 'var(--font-ibm-plex-mono)' }}
                  tickFormatter={(val: string) => val.slice(5)}
                />
                <YAxis
                  domain={[-2, 2]}
                  tick={{ fontSize: 10, fill: 'var(--ink-muted)', fontFamily: 'var(--font-ibm-plex-mono)' }}
                />
                <ReferenceLine y={0} stroke="var(--border-strong)" strokeWidth={1} />
                <Tooltip
                  contentStyle={{
                    background: 'var(--bg-surface)',
                    border: '1px solid var(--border)',
                    fontSize: 12,
                    fontFamily: 'var(--font-ibm-plex-mono)',
                  }}
                />
                <Line
                  type="monotone"
                  dataKey="score"
                  stroke="var(--ink)"
                  strokeWidth={1.5}
                  dot={{ r: 2, fill: 'var(--ink)' }}
                  activeDot={{ r: 3 }}
                />
              </LineChart>
            </ResponsiveContainer>
          </div>
        )}
      </div>

      {/* Active narratives */}
      <div className="mb-8">
        <h2 className="label-caps mb-4">ACTIVE NARRATIVES</h2>
        {detail.narratives.length === 0 ? (
          <p className="text-sm text-[var(--ink-muted)]">No active narratives detected for this entity.</p>
        ) : (
          <div>
            {detail.narratives.map((narrative) => (
              <div key={narrative.id} className="py-3 border-b border-[var(--border)]">
                <p className="text-sm font-medium text-[var(--ink)]">
                  {cleanNarrativeLabel(narrative.label)}
                </p>
                <div className="flex items-center gap-3 mt-1.5">
                  <span
                    className="text-[0.625rem] tracking-[0.1em] uppercase px-1.5 py-0.5"
                    style={{
                      color: narrativeTypeColor(narrative.type),
                      border: `1px solid ${narrativeTypeColor(narrative.type)}`,
                      borderRadius: '2px',
                    }}
                  >
                    {narrativeTypeBadge(narrative.type)}
                  </span>
                  <span className="font-mono text-xs text-[var(--ink-secondary)]">
                    {narrative.magnitude > 0 ? '+' : ''}{narrative.magnitude.toFixed(1)}σ
                  </span>
                  <span className="text-xs text-[var(--ink-muted)]">
                    {timeAgo(narrative.detected_at)}
                  </span>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Recent coverage */}
      <div>
        <h2 className="label-caps mb-4">RECENT COVERAGE</h2>
        {detail.top_articles.length === 0 ? (
          <p className="text-sm text-[var(--ink-muted)]">No recent articles found for this entity.</p>
        ) : (
          <div>
            {detail.top_articles.map((article) => (
              <div key={article.id} className="py-3 border-b border-[var(--border)]">
                <span className="label-caps text-[0.5625rem] block mb-1">{article.source}</span>
                {article.url ? (
                  <a
                    href={article.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="font-display text-sm font-medium text-[var(--ink)] hover:text-[var(--accent)] transition-colors"
                  >
                    {article.title}
                  </a>
                ) : (
                  <span className="font-display text-sm font-medium text-[var(--ink)]">{article.title}</span>
                )}
                <span className="font-mono text-xs text-[var(--ink-muted)] ml-3">
                  {article.published_at ? timeAgo(article.published_at) : ''}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
    </div>
  );
}
