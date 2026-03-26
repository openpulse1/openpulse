'use client';

import { useEffect, useState } from 'react';
import { LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, Area, AreaChart } from 'recharts';
import { SentimentBadge } from '@/components/dashboard/SentimentBadge';
import { TrendArrow } from '@/components/dashboard/TrendArrow';
import { SkeletonCard } from '@/components/dashboard/SkeletonCard';

interface EntityOption {
  entity_id: string;
  entity_name: string;
  weighted_score: number;
  trend: 'rising' | 'falling' | 'stable';
}

interface EntityDetail {
  entity: { id: string; name: string; type: string };
  sentiment_history: Array<{ date: string; score: number }>;
  narrative_shifts: Array<{ id: string; narrative_tag: string; shift_type: string; magnitude: number; detected_at: string }>;
  source_breakdown: Array<{ source: string; volume: number; credibility_tier: number }>;
  recent_articles: Array<{ id: string; title: string; source_name: string; sentiment_score: number }>;
}

function credibilityLabel(tier: number): { text: string; color: string } {
  if (tier >= 4) return { text: 'AUTHORITATIVE', color: 'text-[var(--positive)]' };
  if (tier >= 3) return { text: 'RELIABLE', color: 'text-[var(--accent)]' };
  return { text: 'STANDARD', color: 'text-[var(--text-muted)]' };
}

export default function EntitiesPage() {
  const [entities, setEntities] = useState<EntityOption[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<EntityDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [detailLoading, setDetailLoading] = useState(false);

  useEffect(() => {
    fetch('/api/dashboard/watchlist')
      .then((r) => r.ok ? r.json() : null)
      .then((d) => {
        if (d?.watchlist) setEntities(d.watchlist);
      })
      .catch(() => {})
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    if (!selectedId) return;
    setDetailLoading(true);
    fetch(`/api/dashboard/entity/${selectedId}`)
      .then((r) => r.ok ? r.json() : null)
      .then((d) => {
        if (d) setDetail(d);
      })
      .catch(() => {})
      .finally(() => setDetailLoading(false));
  }, [selectedId]);

  const selected = entities.find((e) => e.entity_id === selectedId);

  return (
    <div className="space-y-4">
      {/* Entity Selector */}
      <div className="flex items-center gap-4">
        <select
          value={selectedId ?? ''}
          onChange={(e) => setSelectedId(e.target.value || null)}
          className="bg-[var(--bg-card)] border border-[var(--border)] rounded-lg px-4 py-2 text-sm text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
        >
          <option value="">Select entity...</option>
          {entities.map((e) => (
            <option key={e.entity_id} value={e.entity_id}>{e.entity_name}</option>
          ))}
        </select>
        {selected && (
          <div className="flex items-center gap-3">
            <SentimentBadge score={selected.weighted_score} size="md" />
            <TrendArrow trend={selected.trend} />
          </div>
        )}
      </div>

      {loading && <SkeletonCard lines={6} />}

      {!selectedId && !loading && (
        <div className="flex flex-col items-center justify-center py-24 text-[var(--text-muted)]">
          <p className="text-lg font-display font-semibold">Select an entity to view deep intelligence</p>
          <p className="text-sm mt-1">Choose from your watchlist above</p>
        </div>
      )}

      {selectedId && detail && !detailLoading && (
        <>
          {/* Header */}
          <div className="bg-[var(--bg-card)] border border-[var(--border)] rounded-lg p-6">
            <div className="flex items-start justify-between">
              <div>
                <h1 className="font-display text-2xl font-extrabold text-[var(--text-primary)]">{detail.entity.name}</h1>
                <p className="text-sm text-[var(--text-secondary)] mt-0.5 capitalize">{detail.entity.type.replace('_', ' ')}</p>
              </div>
              <div className="text-right">
                <p className="text-[10px] font-display tracking-widest text-[var(--text-muted)] uppercase">Sentiment</p>
                <p className="text-3xl font-bold" style={{ fontFamily: 'var(--font-jetbrains-mono)', color: (selected?.weighted_score ?? 0) > 0 ? 'var(--positive)' : 'var(--negative)' }}>
                  {(selected?.weighted_score ?? 0) >= 0 ? '+' : ''}{(selected?.weighted_score ?? 0).toFixed(2)}
                </p>
              </div>
            </div>
          </div>

          {/* Chart */}
          <div className="bg-[var(--bg-card)] border border-[var(--border)] rounded-lg p-4">
            <h2 className="font-display text-xs font-semibold tracking-widest text-[var(--text-secondary)] uppercase mb-4">
              30-Day Sentiment Equilibrium
            </h2>
            <ResponsiveContainer width="100%" height={300}>
              <AreaChart data={detail.sentiment_history}>
                <defs>
                  <linearGradient id="sentGrad" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="var(--accent)" stopOpacity={0.15} />
                    <stop offset="95%" stopColor="var(--accent)" stopOpacity={0} />
                  </linearGradient>
                </defs>
                <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
                <XAxis dataKey="date" tick={{ fontSize: 10, fill: 'var(--text-muted)' }} tickLine={false} />
                <YAxis domain={[-1, 1]} tick={{ fontSize: 10, fill: 'var(--text-muted)' }} tickLine={false} />
                <Tooltip
                  contentStyle={{ background: 'var(--bg-elevated)', border: '1px solid var(--border)', borderRadius: 8, fontSize: 12 }}
                  labelStyle={{ color: 'var(--text-secondary)' }}
                />
                <Area type="monotone" dataKey="score" stroke="var(--accent)" strokeWidth={2} fill="url(#sentGrad)" />
              </AreaChart>
            </ResponsiveContainer>
          </div>

          {/* Two columns: Narrative Shifts + Source Breakdown */}
          <div className="grid grid-cols-2 gap-4 max-[768px]:grid-cols-1">
            {/* Narrative Shifts */}
            <div className="bg-[var(--bg-card)] border border-[var(--border)] rounded-lg p-4">
              <div className="flex items-center justify-between mb-3">
                <h2 className="font-display text-xs font-semibold tracking-widest text-[var(--text-secondary)] uppercase">
                  Active Narrative Shifts
                </h2>
                {detail.narrative_shifts.length > 0 && (
                  <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-[var(--warning-bg)] text-[var(--warning)]" style={{ fontFamily: 'var(--font-jetbrains-mono)' }}>
                    {detail.narrative_shifts.length} DETECTED
                  </span>
                )}
              </div>
              {detail.narrative_shifts.length === 0 ? (
                <p className="text-sm text-[var(--text-muted)]">No active shifts</p>
              ) : (
                <div className="space-y-2">
                  {detail.narrative_shifts.map((shift) => (
                    <div key={shift.id} className="p-2 rounded bg-[var(--bg-elevated)]">
                      <div className="flex items-center justify-between">
                        <span className="text-sm font-medium text-[var(--text-primary)]">{shift.narrative_tag ?? shift.shift_type}</span>
                        <span className="text-xs" style={{ fontFamily: 'var(--font-jetbrains-mono)', color: shift.magnitude > 0 ? 'var(--positive)' : 'var(--negative)' }}>
                          {shift.magnitude > 0 ? '+' : ''}{shift.magnitude.toFixed(1)}&sigma;
                        </span>
                      </div>
                      <span className="text-[10px] text-[var(--text-muted)] uppercase font-display tracking-wider">
                        {shift.shift_type.includes('spike') ? 'CRITICAL SHIFT' : 'EMERGING'}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Source Breakdown */}
            <div className="bg-[var(--bg-card)] border border-[var(--border)] rounded-lg p-4">
              <div className="flex items-center justify-between mb-3">
                <h2 className="font-display text-xs font-semibold tracking-widest text-[var(--text-secondary)] uppercase">
                  Source Breakdown
                </h2>
                <span className="text-[10px] text-[var(--text-muted)]" style={{ fontFamily: 'var(--font-jetbrains-mono)' }}>
                  {detail.source_breakdown.length} ACTIVE FEEDS
                </span>
              </div>
              {detail.source_breakdown.length === 0 ? (
                <p className="text-sm text-[var(--text-muted)]">No source data</p>
              ) : (
                <table className="w-full text-xs">
                  <thead>
                    <tr className="text-[var(--text-muted)] font-display tracking-wider uppercase">
                      <th className="text-left py-1">Source</th>
                      <th className="text-right py-1">Vol</th>
                      <th className="text-right py-1">Tier</th>
                    </tr>
                  </thead>
                  <tbody>
                    {detail.source_breakdown.slice(0, 8).map((src, i) => {
                      const cred = credibilityLabel(src.credibility_tier);
                      return (
                        <tr key={i} className="border-t border-[var(--border)]">
                          <td className="py-1.5 text-[var(--text-primary)]">{src.source}</td>
                          <td className="py-1.5 text-right" style={{ fontFamily: 'var(--font-jetbrains-mono)' }}>{src.volume}</td>
                          <td className={`py-1.5 text-right font-display tracking-wider ${cred.color}`}>{cred.text}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        </>
      )}

      {detailLoading && (
        <div className="space-y-4">
          <SkeletonCard lines={4} />
          <SkeletonCard lines={8} />
        </div>
      )}
    </div>
  );
}
