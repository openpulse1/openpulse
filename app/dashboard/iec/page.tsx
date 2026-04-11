'use client';

import { useEffect, useState } from 'react';
import { LineChart, Line, ResponsiveContainer, ReferenceLine } from 'recharts';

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

export default function IECPage() {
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

  const maxCount = parties.reduce((m, p) => Math.max(m, p.article_count_7d), 1);

  return (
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

          {/* SECTION 2 — 7-DAY SPARKLINES */}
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

            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
                gap: '16px',
              }}
            >
              {parties.map((party) => {
                const hasData = party.sparkline.length > 0;
                const data = hasData
                  ? party.sparkline
                  : [{ date: 'a', score: 0 }, { date: 'b', score: 0 }];
                return (
                  <div
                    key={party.abbr}
                    style={{
                      padding: '12px',
                      borderBottom: '1px solid var(--border)',
                    }}
                  >
                    <span
                      style={{
                        fontSize: '10px',
                        letterSpacing: '0.1em',
                        textTransform: 'uppercase',
                        color: 'var(--ink-muted)',
                        fontFamily: 'var(--font-mono)',
                        display: 'block',
                        marginBottom: '6px',
                      }}
                    >
                      {party.abbr}
                    </span>
                    <ResponsiveContainer width="100%" height={60}>
                      <LineChart data={data} margin={{ top: 4, right: 4, bottom: 4, left: 4 }}>
                        <ReferenceLine y={0} stroke="var(--border)" strokeDasharray="2 2" />
                        <Line
                          type="monotone"
                          dataKey="score"
                          stroke={hasData ? 'var(--accent)' : 'var(--border)'}
                          strokeWidth={1.5}
                          dot={false}
                          isAnimationActive={false}
                        />
                      </LineChart>
                    </ResponsiveContainer>
                  </div>
                );
              })}
            </div>
          </section>
        </>
      )}
    </div>
  );
}
