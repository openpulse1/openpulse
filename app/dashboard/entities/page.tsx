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

interface WatchlistEntity {
  entity_id: string;
  entity_name: string;
  entity_type?: string;
  weighted_score: number;
  trend: 'rising' | 'falling' | 'stable';
}

interface SentimentPoint {
  date: string;
  score: number;
}

interface NarrativeShift {
  id: string;
  narrative_tag: string;
  shift_type: string;
  magnitude: number;
  detected_at: string;
}

interface SourceRow {
  source: string;
  volume: number;
  credibility_tier: number;
}

interface EntityDetail {
  entity: { id: string; name: string; type: string };
  sentiment_history: SentimentPoint[];
  narrative_shifts: NarrativeShift[];
  source_breakdown: SourceRow[];
  recent_articles: Array<{ id: string; title: string; source_name: string; sentiment_score: number }>;
}

function cleanNarrativeLabel(label: string): string {
  const lower = label.toLowerCase();
  if (lower.includes('spike') && lower.includes('negative')) return 'Negative Sentiment Spike';
  if (lower.includes('spike') && lower.includes('positive')) return 'Positive Sentiment Surge';
  if (lower.includes('reversal') && lower.includes('positive')) return 'Positive Reversal';
  if (lower.includes('reversal') && lower.includes('negative')) return 'Negative Reversal';
  if (lower.includes('sustained') && lower.includes('decline')) return 'Sustained Decline';
  if (lower.includes('sustained') && lower.includes('recovery')) return 'Sustained Recovery';
  return label
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .slice(0, 60);
}

function credibilityLabel(tier: number): string {
  if (tier === 1) return 'AUTHORITATIVE';
  if (tier === 2) return 'RELIABLE';
  return 'STANDARD';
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

export default function EntitiesPage() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const selectedId = searchParams.get('id');

  const [watchlist, setWatchlist] = useState<WatchlistEntity[]>([]);
  const [detail, setDetail] = useState<EntityDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState(false);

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
    if (!selectedId) {
      setDetail(null);
      return;
    }
    setDetailLoading(true);
    setDetailError(false);
    fetch(`/api/dashboard/entity/${selectedId}`)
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
  }, [selectedId]);

  if (error) {
    return (
      <div className="pt-6">
        <button onClick={loadWatchlist} className="text-sm text-[var(--accent)] hover:underline">
          Failed to load — click to retry
        </button>
      </div>
    );
  }

  if (loading) {
    return (
      <div className="space-y-3 pt-6">
        {[1, 2, 3, 4].map((i) => <div key={i} className="skeleton-line w-1/2" />)}
      </div>
    );
  }

  // Entity list view
  if (!selectedId) {
    return (
      <div>
        <h1 className="font-display text-2xl font-semibold text-[var(--ink)] mb-1">Entities</h1>
        <p className="text-sm text-[var(--ink-muted)] mb-6">Select an entity to view detailed analysis</p>
        <div>
          <div className="flex items-center border-b border-[var(--border-strong)] pb-2 mb-0">
            <span className="label-caps flex-1">ENTITY</span>
            <span className="label-caps w-24 text-right">SCORE</span>
            <span className="label-caps w-16 text-right">TREND</span>
          </div>
          {watchlist.map((entity) => (
            <button
              key={entity.entity_id}
              onClick={() => router.push(`/dashboard/entities?id=${entity.entity_id}`)}
              className="w-full flex items-center py-3 border-b border-[var(--border)] hover:bg-[var(--bg-elevated)] transition-colors text-left cursor-pointer"
            >
              <span className="text-sm font-medium text-[var(--ink)] flex-1">
                {entity.entity_name}
                {entity.entity_type && (
                  <span className="label-caps text-[0.5625rem] ml-2">{entity.entity_type.replace(/_/g, ' ')}</span>
                )}
              </span>
              <span
                className="font-mono text-sm w-24 text-right"
                style={{ color: scoreColor(entity.weighted_score) }}
              >
                {formatScore(entity.weighted_score)}
              </span>
              <span
                className="font-mono text-sm w-16 text-right"
                style={{ color: scoreColor(entity.weighted_score) }}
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
    );
  }

  // Detail view
  if (detailLoading) {
    return (
      <div className="space-y-3 pt-6">
        {[1, 2, 3].map((i) => <div key={i} className="skeleton-line w-2/3" />)}
      </div>
    );
  }

  if (detailError || !detail) {
    return (
      <div className="pt-6">
        <button
          onClick={() => router.push('/dashboard/entities')}
          className="text-sm text-[var(--ink-muted)] hover:text-[var(--ink)] mb-4 block tracking-[0.08em]"
        >
          ← BACK TO ENTITIES
        </button>
        <p className="text-sm text-[var(--accent)]">Failed to load entity data. The entity may not exist.</p>
      </div>
    );
  }

  const currentScore = detail.sentiment_history.length > 0
    ? detail.sentiment_history[detail.sentiment_history.length - 1].score
    : 0;

  const currentEntity = watchlist.find((e) => e.entity_id === selectedId);

  return (
    <div>
      <button
        onClick={() => router.push('/dashboard/entities')}
        className="text-sm text-[var(--ink-muted)] hover:text-[var(--ink)] mb-4 block tracking-[0.08em]"
      >
        ← BACK TO ENTITIES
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
            style={{ color: scoreColor(currentScore) }}
          >
            {formatScore(currentScore)}
          </span>
          {currentEntity && (
            <span
              className="block font-mono text-sm mt-1"
              style={{ color: scoreColor(currentScore) }}
            >
              {trendChar(currentEntity.trend)} {currentEntity.trend}
            </span>
          )}
        </div>
      </div>

      <hr className="border-[var(--border)] mb-6" />

      {/* 30-day chart */}
      <div className="mb-8">
        <h2 className="label-caps mb-4">30-DAY SENTIMENT</h2>
        {detail.sentiment_history.length === 0 ? (
          <p className="text-sm text-[var(--ink-muted)]">No sentiment data available yet. Data appears after the next pipeline run.</p>
        ) : detail.sentiment_history.length < 2 ? (
          <div>
            <p className="text-sm text-[var(--ink-muted)]">
              Insufficient data for chart — {detail.sentiment_history.length} data point{detail.sentiment_history.length === 1 ? '' : 's'}.
              Check back after the next pipeline run.
            </p>
            <p className="font-mono text-sm text-[var(--ink-secondary)] mt-2">
              Latest score: {detail.sentiment_history[0]?.score.toFixed(2) ?? 'N/A'} ({detail.sentiment_history[0]?.date ?? ''})
            </p>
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

      {/* Two column: narratives + sources */}
      <div className="grid grid-cols-2 gap-8">
        <div>
          <h2 className="label-caps mb-4">ACTIVE NARRATIVES</h2>
          {detail.narrative_shifts.length === 0 ? (
            <p className="text-sm text-[var(--ink-muted)]">No active narrative shifts</p>
          ) : (
            <div>
              {detail.narrative_shifts.map((shift) => (
                <div key={shift.id} className="py-2.5 border-b border-[var(--border)]">
                  <p className="text-sm font-medium text-[var(--ink)]">
                    {cleanNarrativeLabel(shift.narrative_tag ?? shift.shift_type)}
                  </p>
                  <div className="flex items-center gap-3 mt-1">
                    <span
                      className="text-[0.625rem] tracking-[0.1em] uppercase border border-[var(--border)] px-1.5 py-0.5"
                      style={{ borderRadius: '2px' }}
                    >
                      {shift.shift_type}
                    </span>
                    <span className="font-mono text-xs text-[var(--ink-secondary)]">
                      {shift.magnitude > 0 ? '+' : ''}{shift.magnitude.toFixed(1)}σ
                    </span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div>
          <h2 className="label-caps mb-4">SOURCE BREAKDOWN</h2>
          {detail.source_breakdown.length === 0 ? (
            <p className="text-sm text-[var(--ink-muted)]">No sources in last 48 hours</p>
          ) : (
            <div>
              <div className="flex items-center border-b border-[var(--border-strong)] pb-2">
                <span className="label-caps flex-1">PUBLICATION</span>
                <span className="label-caps w-16 text-right">VOLUME</span>
                <span className="label-caps w-32 text-right">CREDIBILITY</span>
              </div>
              {detail.source_breakdown.map((src) => (
                <div key={src.source} className="flex items-center py-2 border-b border-[var(--border)]">
                  <span className="text-sm text-[var(--ink)] flex-1 truncate">{src.source}</span>
                  <span className="font-mono text-sm text-[var(--ink-secondary)] w-16 text-right">{src.volume}</span>
                  <span className="label-caps text-[0.625rem] w-32 text-right">{credibilityLabel(src.credibility_tier)}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Recent articles */}
      {detail.recent_articles.length > 0 && (
        <div className="mt-8">
          <h2 className="label-caps mb-4">RECENT ARTICLES</h2>
          <div>
            <div className="flex items-center border-b border-[var(--border-strong)] pb-2">
              <span className="label-caps flex-1">HEADLINE</span>
              <span className="label-caps w-32">SOURCE</span>
              <span className="label-caps w-20 text-right">SENTIMENT</span>
            </div>
            {detail.recent_articles.map((article) => (
              <div key={article.id} className="flex items-center py-2.5 border-b border-[var(--border)]">
                <span className="text-sm text-[var(--ink)] flex-1 truncate">{article.title}</span>
                <span className="text-sm text-[var(--ink-muted)] w-32 truncate">{article.source_name}</span>
                <span
                  className="font-mono text-sm w-20 text-right"
                  style={{ color: scoreColor(article.sentiment_score) }}
                >
                  {formatScore(article.sentiment_score)}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
