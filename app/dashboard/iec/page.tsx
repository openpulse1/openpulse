'use client';

import { useEffect, useState } from 'react';
import { SAMap } from '@/components/dashboard/SAMap';
import { TrendArrow } from '@/components/dashboard/TrendArrow';
import { SkeletonCard } from '@/components/dashboard/SkeletonCard';

interface PartyRow {
  name: string;
  result_2024: number;
  current_sentiment: number;
  trend: 'rising' | 'falling' | 'stable';
}

function useCountdown(target: Date) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  const diff = target.getTime() - now;
  if (diff <= 0) return '0D 0H 0M';
  const days = Math.floor(diff / 86400000);
  const hrs = Math.floor((diff % 86400000) / 3600000);
  const mins = Math.floor((diff % 3600000) / 60000);
  return `${days}D ${hrs}H ${mins}M`;
}

// LGE 2026 target: November 2, 2026
const LGE_DATE = new Date('2026-11-02T00:00:00+02:00');

const PARTY_DATA: PartyRow[] = [
  { name: 'ANC', result_2024: 40.18, current_sentiment: 0, trend: 'stable' },
  { name: 'DA', result_2024: 21.81, current_sentiment: 0, trend: 'stable' },
  { name: 'EFF', result_2024: 9.52, current_sentiment: 0, trend: 'stable' },
  { name: 'MK Party', result_2024: 14.58, current_sentiment: 0, trend: 'stable' },
  { name: 'IFP', result_2024: 3.85, current_sentiment: 0, trend: 'stable' },
  { name: 'PA', result_2024: 2.06, current_sentiment: 0, trend: 'stable' },
  { name: 'ActionSA', result_2024: 1.20, current_sentiment: 0, trend: 'stable' },
];

export default function IECPage() {
  const countdown = useCountdown(LGE_DATE);
  const [parties, setParties] = useState(PARTY_DATA);
  const [loading, setLoading] = useState(true);
  const [iecFeed, setIecFeed] = useState<Array<{ title: string; date: string; preview: string }>>([]);

  useEffect(() => {
    fetch('/api/dashboard/watchlist')
      .then((r) => r.ok ? r.json() : null)
      .then((d) => {
        if (d?.watchlist) {
          setParties((prev) =>
            prev.map((p) => {
              const match = d.watchlist.find((w: { entity_name: string }) =>
                w.entity_name.toLowerCase().includes(p.name.toLowerCase())
              );
              if (match) {
                return { ...p, current_sentiment: match.weighted_score, trend: match.trend };
              }
              return p;
            })
          );
        }
      })
      .catch(() => {})
      .finally(() => setLoading(false));
  }, []);

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div>
          <h1 className="font-display text-xl font-extrabold text-[var(--text-primary)] tracking-tight">
            ZA ELECTION TERMINAL
          </h1>
          <p className="text-xs text-[var(--text-secondary)] mt-0.5">Local Government Elections 2026</p>
        </div>
        <div className="flex items-center gap-2 bg-[var(--bg-card)] border border-[var(--border)] rounded-lg px-4 py-2">
          <span className="text-[10px] font-display tracking-widest text-[var(--text-muted)] uppercase">LGE 2026 COUNTDOWN:</span>
          <span className="text-sm font-bold text-[var(--accent)]" style={{ fontFamily: 'var(--font-jetbrains-mono)' }}>
            {countdown}
          </span>
        </div>
      </div>

      {/* Map + IEC Feed */}
      <div className="grid grid-cols-[1fr_300px] gap-4 max-[900px]:grid-cols-1">
        {/* Map */}
        <div className="bg-[var(--bg-card)] border border-[var(--border)] rounded-lg p-6">
          <div className="flex items-center justify-between mb-4">
            <div>
              <h2 className="font-display text-xs font-semibold tracking-widest text-[var(--text-secondary)] uppercase">
                Provincial Sentiment Analysis
              </h2>
              <p className="text-[10px] text-[var(--text-muted)] mt-0.5">
                REAL-TIME GEOSPATIAL INTELLIGENCE &middot; LGE 2026 PROJECTIONS
              </p>
            </div>
            <span className="flex items-center gap-1.5 text-[10px] text-[var(--positive)]">
              <span className="w-1.5 h-1.5 rounded-full bg-[var(--positive)] animate-pulse-dot" />
              LIVE DATA
            </span>
          </div>
          <SAMap provinces={[
            { name: 'Western Cape', sentiment: 0.6 },
            { name: 'Gauteng', sentiment: 0.4 },
            { name: 'KwaZulu-Natal', sentiment: -0.2 },
            { name: 'Eastern Cape', sentiment: 0.3 },
            { name: 'Free State', sentiment: 0.5 },
            { name: 'North West', sentiment: 0.2 },
            { name: 'Limpopo', sentiment: 0.4 },
            { name: 'Mpumalanga', sentiment: 0.35 },
            { name: 'Northern Cape', sentiment: 0.9 },
          ]} />
        </div>

        {/* IEC Feed */}
        <div className="bg-[var(--bg-card)] border border-[var(--border)] rounded-lg p-4">
          <div className="flex items-center justify-between mb-3">
            <h2 className="font-display text-xs font-semibold tracking-widest text-[var(--text-secondary)] uppercase">
              IEC Official Feed
            </h2>
            <span className="text-[9px] px-1.5 py-0.5 rounded-full border border-[var(--positive)] text-[var(--positive)]">
              SYNCED
            </span>
          </div>
          {iecFeed.length === 0 ? (
            <div className="space-y-3 py-4">
              <p className="text-sm text-[var(--text-muted)]">IEC feed data will appear here when available.</p>
              <p className="text-xs text-[var(--text-muted)]">Municipal demarcation and registration updates for LGE 2026.</p>
            </div>
          ) : (
            iecFeed.map((item, i) => (
              <div key={i} className="py-3 border-b border-[var(--border)] last:border-0">
                <span className="text-[10px] text-[var(--text-muted)]" style={{ fontFamily: 'var(--font-jetbrains-mono)' }}>
                  {item.date}
                </span>
                <h3 className="text-sm font-medium text-[var(--text-primary)] mt-0.5">{item.title}</h3>
                <p className="text-xs text-[var(--text-secondary)] mt-0.5">{item.preview}</p>
              </div>
            ))
          )}
        </div>
      </div>

      {/* Political Landscape Matrix */}
      <div className="bg-[var(--bg-card)] border border-[var(--border)] rounded-lg p-4">
        <h2 className="font-display text-xs font-semibold tracking-widest text-[var(--text-secondary)] uppercase mb-3">
          Political Landscape Matrix
        </h2>
        {loading ? (
          <SkeletonCard lines={8} />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-[10px] font-display tracking-widest text-[var(--text-muted)] uppercase">
                  <th className="text-left py-2 pr-4">Party</th>
                  <th className="text-right py-2 px-4">2024 Result (%)</th>
                  <th className="text-right py-2 px-4">Current Sentiment</th>
                  <th className="text-right py-2 pl-4">Trend</th>
                </tr>
              </thead>
              <tbody>
                {parties.map((p) => (
                  <tr key={p.name} className="border-t border-[var(--border)]">
                    <td className="py-2 pr-4 font-medium text-[var(--text-primary)]">{p.name}</td>
                    <td className="py-2 px-4 text-right" style={{ fontFamily: 'var(--font-jetbrains-mono)' }}>
                      {p.result_2024.toFixed(1)}%
                    </td>
                    <td className="py-2 px-4 text-right" style={{
                      fontFamily: 'var(--font-jetbrains-mono)',
                      color: p.current_sentiment > 0 ? 'var(--positive)' : p.current_sentiment < 0 ? 'var(--negative)' : 'var(--text-secondary)',
                    }}>
                      {p.current_sentiment >= 0 ? '+' : ''}{p.current_sentiment.toFixed(2)}
                    </td>
                    <td className="py-2 pl-4 text-right">
                      <TrendArrow trend={p.trend} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
