'use client';

import { useEffect, useState } from 'react';
import { SAMap } from '@/components/dashboard/SAMap';

interface PartyData {
  entity_id: string;
  name: string;
  result_2024: string;
  sentiment: number;
  trend: 'rising' | 'falling' | 'stable';
}

function useCountdown(target: Date) {
  const [days, setDays] = useState(0);

  useEffect(() => {
    const update = () => {
      const diff = target.getTime() - Date.now();
      setDays(Math.max(0, Math.floor(diff / (1000 * 60 * 60 * 24))));
    };
    update();
    const interval = setInterval(update, 60_000);
    return () => clearInterval(interval);
  }, [target]);

  return days;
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

export default function IECPage() {
  const electionDate = new Date('2026-11-02T00:00:00');
  const daysLeft = useCountdown(electionDate);
  const [parties, setParties] = useState<PartyData[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);

  const loadData = () => {
    setLoading(true);
    setError(false);
    fetch('/api/dashboard/iec')
      .then((r) => r.json())
      .then((data) => {
        setParties(data.parties ?? []);
        setLoading(false);
      })
      .catch(() => {
        setError(true);
        setLoading(false);
      });
  };

  useEffect(() => { loadData(); }, []);

  return (
    <div>
      <h1 className="font-display text-3xl font-bold text-[var(--ink)]">ZA Election Terminal</h1>
      <p className="label-caps mt-1 mb-2">LOCAL GOVERNMENT ELECTIONS 2026</p>
      <p className="font-mono text-lg text-[var(--ink-secondary)] mb-8">
        ELECTION WINDOW OPENS IN <span className="text-[var(--ink)] font-medium">{daysLeft}</span> DAYS
      </p>

      <hr className="border-[var(--border)] mb-8" />

      <div className="grid grid-cols-[1fr_360px] gap-8">
        <div>
          <h2 className="label-caps mb-4">PARTY MATRIX</h2>
          <div className="flex items-center border-b border-[var(--border-strong)] pb-2">
            <span className="label-caps flex-1">PARTY</span>
            <span className="label-caps w-28 text-right">2024 RESULT</span>
            <span className="label-caps w-24 text-right">SENTIMENT</span>
            <span className="label-caps w-16 text-right">TREND</span>
          </div>
          {error ? (
            <button onClick={loadData} className="text-sm text-[var(--accent)] hover:underline mt-3">
              Failed to load — click to retry
            </button>
          ) : loading ? (
            <div className="space-y-3 mt-3">
              {[1, 2, 3, 4, 5].map((i) => <div key={i} className="skeleton-line w-full" />)}
            </div>
          ) : (
            parties.map((party) => (
              <div key={party.entity_id} className="flex items-center py-3 border-b border-[var(--border)]">
                <span className="text-sm font-medium text-[var(--ink)] flex-1">{party.name}</span>
                <span className="font-mono text-sm text-[var(--ink-secondary)] w-28 text-right">{party.result_2024}</span>
                <span
                  className="font-mono text-sm w-24 text-right font-medium"
                  style={{ color: scoreColor(party.sentiment) }}
                >
                  {formatScore(party.sentiment)}
                </span>
                <span
                  className="font-mono text-sm w-16 text-right"
                  style={{ color: scoreColor(party.sentiment) }}
                >
                  {trendChar(party.trend)}
                </span>
              </div>
            ))
          )}
        </div>

        <div>
          <h2 className="label-caps mb-4">PROVINCIAL SENTIMENT</h2>
          <SAMap parties={parties.map((p) => ({ name: p.name, sentiment: p.sentiment }))} />
        </div>
      </div>
    </div>
  );
}
