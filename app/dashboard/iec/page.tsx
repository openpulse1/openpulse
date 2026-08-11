'use client';

import { useEffect, useMemo, useState } from 'react';
import {
  LineChart,
  Line,
  ResponsiveContainer,
  ReferenceLine,
  XAxis,
  YAxis,
  Tooltip,
  CartesianGrid,
  Legend,
} from 'recharts';
import SAProvinceMap, { ProvinceData } from '@/components/SAProvinceMap';

const provinceData: ProvinceData[] = [
  { province: 'Western Cape', dominantParty: 'DA', sentimentScore: 0.12, articleCount: 84 },
  { province: 'Gauteng', dominantParty: 'ANC', sentimentScore: -0.28, articleCount: 210 },
  { province: 'KwaZulu-Natal', dominantParty: 'MK Party', sentimentScore: -0.55, articleCount: 143 },
  { province: 'Eastern Cape', dominantParty: 'ANC', sentimentScore: -0.31, articleCount: 67 },
  { province: 'Free State', dominantParty: 'ANC', sentimentScore: -0.22, articleCount: 45 },
  { province: 'Limpopo', dominantParty: 'ANC', sentimentScore: -0.18, articleCount: 52 },
  { province: 'Mpumalanga', dominantParty: 'ANC', sentimentScore: -0.35, articleCount: 38 },
  { province: 'North West', dominantParty: 'ANC', sentimentScore: -0.41, articleCount: 29 },
  { province: 'Northern Cape', dominantParty: 'ANC', sentimentScore: -0.09, articleCount: 18 },
];

interface SparklinePoint {
  date: string;
  score: number;
}

interface PartyData {
  abbr: string;
  full: string;
  entity_id: string | null;
  result_2024: number;
  sentiment: number | null;
  trend: 'rising' | 'falling' | 'stable';
  momentum: number | null;
  article_count_7d: number;
  sparkline: SparklinePoint[];
}

function formatScore(score: number | null): string {
  if (score === null) return '—';
  const sign = score > 0 ? '+' : '';
  return `${sign}${score.toFixed(2)}`;
}

function scoreColor(score: number | null): string {
  if (score === null) return 'var(--ink-muted)';
  if (score > 0.05) return 'var(--positive)';
  if (score < -0.05) return 'var(--negative)';
  return 'var(--ink-muted)';
}

function trendMark(trend: PartyData['trend']): { char: string; color: string } {
  if (trend === 'rising') return { char: '↑', color: 'var(--positive)' };
  if (trend === 'falling') return { char: '↓', color: 'var(--negative)' };
  return { char: '→', color: 'var(--ink-muted)' };
}

function tier(count: number): { label: string; color: string } {
  if (count > 20) return { label: 'HIGH', color: 'var(--positive)' };
  if (count >= 5) return { label: 'MEDIUM', color: 'var(--ink-muted)' };
  return { label: 'LOW', color: 'var(--negative)' };
}

const PARTY_COLORS: Record<string, string> = {
  ANC: '#FFD700',
  DA: '#00A5E5',
  MK: '#1F7A1F',
  EFF: '#D2042D',
  IFP: '#FF6B00',
  'FF+': '#8B4513',
  PA: '#9B00FF',
  ActionSA: '#00CED1',
  Rise: '#FF1493',
};

export default function IECPage() {
  const [parties, setParties] = useState<PartyData[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [selectedParty, setSelectedParty] = useState<string>('ALL');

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

  useEffect(() => {
    const timer = window.setTimeout(loadData, 0);
    return () => window.clearTimeout(timer);
  }, []);

  const maxCount = parties.reduce((m, p) => Math.max(m, p.article_count_7d), 1);

  // Build merged chart data: one row per date, columns per party
  const chartData = useMemo(() => {
    const dateMap = new Map<string, Record<string, number | string>>();
    for (const p of parties) {
      for (const pt of p.sparkline) {
        const row = dateMap.get(pt.date) ?? { date: pt.date };
        row[p.abbr] = pt.score;
        dateMap.set(pt.date, row);
      }
    }
    return Array.from(dateMap.values()).sort((a, b) =>
      String(a.date).localeCompare(String(b.date))
    );
  }, [parties]);

  const partiesToRender = selectedParty === 'ALL'
    ? parties
    : parties.filter((p) => p.abbr === selectedParty);

  return (
    <div style={{ height: 'calc(100vh - 64px)', overflowY: 'auto' }} className="panel-scroll pr-4">
    <div>
      <h1
        className="font-mono"
        style={{
          fontSize: '18px',
          letterSpacing: '0.12em',
          textTransform: 'uppercase',
          color: 'var(--ink)',
          margin: 0,
        }}
      >
        ELECTORAL INTELLIGENCE
      </h1>
      <p
        style={{
          fontSize: '11px',
          letterSpacing: '0.1em',
          color: 'var(--ink-muted)',
          marginTop: '6px',
          marginBottom: '28px',
          fontFamily: 'var(--font-mono)',
        }}
      >
        IEC PARTY SENTIMENT MONITOR — 2026 LOCAL GOVERNMENT ELECTIONS
      </p>

      {error ? (
        <button onClick={loadData} className="text-sm text-[var(--accent)] hover:underline">
          Failed to load — click to retry
        </button>
      ) : loading ? (
        <div className="space-y-3">
          {[1, 2, 3, 4].map((i) => <div key={i} className="skeleton-line w-2/3" />)}
        </div>
      ) : (
        <>
          {/* SECTION 1 — PARTY SENTIMENT MATRIX */}
          <section style={{ marginBottom: '40px' }}>
            <h2
              style={{
                fontSize: '10px',
                letterSpacing: '0.15em',
                textTransform: 'uppercase',
                color: 'var(--ink-muted)',
                fontFamily: 'var(--font-mono)',
                marginBottom: '12px',
              }}
            >
              PARTY SENTIMENT MATRIX
            </h2>

            <div style={{ width: '100%' }}>
              {/* Header row */}
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: '2fr 1fr 1fr 1.5fr 1fr',
                  gap: '16px',
                  padding: '8px 12px',
                  borderBottom: '1px solid var(--border-strong)',
                  fontSize: '10px',
                  letterSpacing: '0.15em',
                  textTransform: 'uppercase',
                  color: 'var(--ink-muted)',
                  fontFamily: 'var(--font-mono)',
                }}
              >
                <span>PARTY</span>
                <span style={{ textAlign: 'right' }}>SCORE</span>
                <span style={{ textAlign: 'center' }}>7D TREND</span>
                <span>VOLUME</span>
                <span style={{ textAlign: 'right' }}>TIER</span>
              </div>

              {/* Data rows */}
              {parties.map((party) => {
                const mark = trendMark(party.trend);
                const t = tier(party.article_count_7d);
                const volWidth = Math.min((party.article_count_7d / maxCount) * 120, 120);
                return (
                  <div
                    key={party.abbr}
                    style={{
                      display: 'grid',
                      gridTemplateColumns: '2fr 1fr 1fr 1.5fr 1fr',
                      gap: '16px',
                      padding: '12px',
                      borderBottom: '1px solid var(--border)',
                      fontSize: '13px',
                      transition: 'background 0.15s ease',
                    }}
                    onMouseEnter={(e) => {
                      e.currentTarget.style.background = 'rgba(255,255,255,0.02)';
                    }}
                    onMouseLeave={(e) => {
                      e.currentTarget.style.background = 'transparent';
                    }}
                  >
                    {/* PARTY */}
                    <div>
                      <span
                        style={{
                          fontFamily: 'var(--font-mono)',
                          fontSize: '12px',
                          letterSpacing: '0.05em',
                          color: 'var(--ink)',
                          display: 'block',
                        }}
                      >
                        {party.abbr}
                      </span>
                      <span
                        style={{
                          fontSize: '11px',
                          color: 'var(--ink-muted)',
                          display: 'block',
                          marginTop: '2px',
                        }}
                      >
                        {party.full}
                      </span>
                    </div>

                    {/* SCORE */}
                    <span
                      style={{
                        fontFamily: 'var(--font-mono)',
                        fontSize: '13px',
                        color: scoreColor(party.sentiment),
                        textAlign: 'right',
                        alignSelf: 'center',
                      }}
                    >
                      {formatScore(party.sentiment)}
                    </span>

                    {/* 7D TREND */}
                    <span
                      style={{
                        fontFamily: 'var(--font-mono)',
                        fontSize: '14px',
                        color: mark.color,
                        textAlign: 'center',
                        alignSelf: 'center',
                      }}
                    >
                      {mark.char}
                    </span>

                    {/* VOLUME */}
                    <div style={{ alignSelf: 'center' }}>
                      <div
                        style={{
                          width: `${volWidth}px`,
                          height: '3px',
                          background: 'var(--accent)',
                          borderRadius: '1px',
                        }}
                      />
                      <span
                        style={{
                          fontSize: '10px',
                          fontFamily: 'var(--font-mono)',
                          color: 'var(--ink-muted)',
                          display: 'block',
                          marginTop: '3px',
                        }}
                      >
                        {party.article_count_7d} / 7D
                      </span>
                    </div>

                    {/* TIER */}
                    <div style={{ textAlign: 'right', alignSelf: 'center' }}>
                      <span
                        style={{
                          display: 'inline-block',
                          padding: '2px 6px',
                          fontSize: '9px',
                          letterSpacing: '0.12em',
                          fontFamily: 'var(--font-mono)',
                          color: t.color,
                          border: `1px solid ${t.color}`,
                          borderRadius: '2px',
                          background: 'transparent',
                        }}
                      >
                        {t.label}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>

          {/* SECTION 2 — 7-DAY SENTIMENT TRAJECTORY (single large chart) */}
          <section>
            <h2
              style={{
                fontSize: '10px',
                letterSpacing: '0.15em',
                textTransform: 'uppercase',
                color: 'var(--ink-muted)',
                fontFamily: 'var(--font-mono)',
                marginBottom: '16px',
              }}
            >
              7-DAY SENTIMENT TRAJECTORY
            </h2>

            {/* Party selector tabs */}
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginBottom: '20px' }}>
              <button
                onClick={() => setSelectedParty('ALL')}
                style={{
                  padding: '6px 14px',
                  fontSize: '10px',
                  letterSpacing: '0.12em',
                  fontFamily: 'var(--font-mono)',
                  textTransform: 'uppercase',
                  border: '1px solid var(--border)',
                  background: selectedParty === 'ALL' ? 'var(--accent)' : 'transparent',
                  color: selectedParty === 'ALL' ? '#FAFAF8' : 'var(--ink-muted)',
                  cursor: 'pointer',
                  transition: 'all 0.15s ease',
                }}
              >
                ALL
              </button>
              {parties.map((p) => {
                const isActive = selectedParty === p.abbr;
                const color = PARTY_COLORS[p.abbr] ?? 'var(--accent)';
                return (
                  <button
                    key={p.abbr}
                    onClick={() => setSelectedParty(p.abbr)}
                    style={{
                      padding: '6px 14px',
                      fontSize: '10px',
                      letterSpacing: '0.12em',
                      fontFamily: 'var(--font-mono)',
                      textTransform: 'uppercase',
                      border: `1px solid ${isActive ? color : 'var(--border)'}`,
                      background: isActive ? color : 'transparent',
                      color: isActive ? '#0A0A0A' : 'var(--ink-muted)',
                      cursor: 'pointer',
                      transition: 'all 0.15s ease',
                    }}
                  >
                    {p.abbr}
                  </button>
                );
              })}
            </div>

            {/* Large chart */}
            <div style={{
              padding: '20px',
              border: '1px solid var(--border)',
              background: 'var(--bg-surface)',
            }}>
              {chartData.length === 0 ? (
                <p style={{ fontSize: '12px', color: 'var(--ink-muted)', textAlign: 'center', padding: '80px 0' }}>
                  No sentiment data available yet
                </p>
              ) : (
                <ResponsiveContainer width="100%" height={420}>
                  <LineChart data={chartData} margin={{ top: 16, right: 24, bottom: 8, left: 8 }}>
                    <CartesianGrid stroke="var(--border)" strokeDasharray="2 4" vertical={false} />
                    <XAxis
                      dataKey="date"
                      tick={{ fontSize: 10, fontFamily: 'var(--font-mono)', fill: 'var(--ink-muted)' }}
                      stroke="var(--border)"
                    />
                    <YAxis
                      domain={[-1, 1]}
                      tick={{ fontSize: 10, fontFamily: 'var(--font-mono)', fill: 'var(--ink-muted)' }}
                      stroke="var(--border)"
                    />
                    <Tooltip
                      contentStyle={{
                        background: 'var(--bg-surface)',
                        border: '1px solid var(--border)',
                        fontSize: '12px',
                        fontFamily: 'var(--font-mono)',
                      }}
                    />
                    <ReferenceLine y={0} stroke="var(--border)" strokeDasharray="2 2" />
                    <Legend
                      wrapperStyle={{ fontSize: '10px', fontFamily: 'var(--font-mono)', letterSpacing: '0.08em' }}
                    />
                    {partiesToRender.map((p) => (
                      <Line
                        key={p.abbr}
                        type="monotone"
                        dataKey={p.abbr}
                        stroke={PARTY_COLORS[p.abbr] ?? 'var(--accent)'}
                        strokeWidth={2}
                        dot={{ r: 3 }}
                        isAnimationActive={false}
                        connectNulls
                      />
                    ))}
                  </LineChart>
                </ResponsiveContainer>
              )}
            </div>
          </section>

          {/* SECTION 3 — REGIONAL SENTIMENT */}
          <section style={{ marginTop: '40px' }}>
            <h2
              style={{
                fontSize: '10px',
                letterSpacing: '0.15em',
                textTransform: 'uppercase',
                color: 'var(--ink-muted)',
                fontFamily: 'var(--font-mono)',
                marginBottom: '16px',
              }}
            >
              REGIONAL SENTIMENT
            </h2>
            <div
              style={{
                padding: '20px',
                border: '1px solid var(--border)',
                background: 'var(--bg-surface)',
              }}
            >
              <SAProvinceMap data={provinceData} height={520} />
            </div>
          </section>
        </>
      )}
    </div>
    </div>
  );
}
