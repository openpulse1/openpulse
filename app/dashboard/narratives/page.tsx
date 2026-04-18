'use client';

import { useEffect, useMemo, useState } from 'react';
import {
  BarChart,
  Bar,
  ResponsiveContainer,
  XAxis,
  YAxis,
  Tooltip,
  CartesianGrid,
} from 'recharts';
import { cleanNarrativeLabel } from '@/lib/utils/narratives';

interface NarrativeShift {
  id: string;
  entity_id: string;
  entity_name: string;
  detected_at: string;
  shift_type: string;
  magnitude: number;
  baseline_score: number;
  current_score: number;
  narrative_tag: string | null;
  source_count: number;
}

function timeAgo(dateStr: string): string {
  const diff = Date.now() - new Date(dateStr).getTime();
  const mins = Math.floor(diff / 60_000);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

function isNegative(type: string): boolean {
  const t = (type || '').toLowerCase();
  return t.includes('negative') || t.includes('decline');
}

function isPositive(type: string): boolean {
  const t = (type || '').toLowerCase();
  return t.includes('positive') || t.includes('recovery');
}

type FilterValue = 'all' | 'negative' | 'positive' | 'high';

const FILTER_TABS: Array<{ label: string; value: FilterValue }> = [
  { label: 'ALL', value: 'all' },
  { label: 'NEGATIVE', value: 'negative' },
  { label: 'POSITIVE', value: 'positive' },
  { label: 'HIGH (\u22651.5\u03A3)', value: 'high' },
];

export default function NarrativesPage() {
  const [narratives, setNarratives] = useState<NarrativeShift[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [filter, setFilter] = useState<FilterValue>('all');

  const loadData = () => {
    setLoading(true);
    setError(false);
    fetch('/api/dashboard/narratives')
      .then((r) => r.json())
      .then((data) => {
        setNarratives(data.narratives ?? []);
        setLoading(false);
      })
      .catch(() => {
        setError(true);
        setLoading(false);
      });
  };

  useEffect(() => { loadData(); }, []);

  const narrativeShifts = narratives;
  const activeFilter = filter;

  const narrativeData = useMemo(() => {
    const negative = narratives.filter((n) => isNegative(n.shift_type)).length;
    const positive = narratives.filter((n) => isPositive(n.shift_type)).length;
    const high_magnitude = narratives.filter((n) => (n.magnitude || 0) >= 1.5).length;
    return {
      active_shifts: narratives.length,
      negative,
      positive,
      high_magnitude,
    };
  }, [narratives]);

  const chartData = useMemo(() => {
    const counts = new Map<string, { name: string; negative: number; positive: number }>();
    for (const n of narratives) {
      const name = n.entity_name || 'Unknown';
      const row = counts.get(name) ?? { name, negative: 0, positive: 0 };
      if (isNegative(n.shift_type)) row.negative++;
      else row.positive++;
      counts.set(name, row);
    }
    return Array.from(counts.values())
      .sort((a, b) => (b.negative + b.positive) - (a.negative + a.positive))
      .slice(0, 10);
  }, [narratives]);

  const filteredNarratives = useMemo(() => {
    return narratives
      .filter((n) => {
        if (filter === 'all') return true;
        if (filter === 'negative') return isNegative(n.shift_type);
        if (filter === 'positive') return isPositive(n.shift_type);
        if (filter === 'high') return (n.magnitude || 0) >= 1.5;
        return true;
      })
      .map((n) => ({
        ...n,
        narrative: cleanNarrativeLabel(n.narrative_tag ?? n.shift_type),
      }));
  }, [narratives, filter]);

  const topNarratives = useMemo(() => {
    return narratives.slice(0, 8).map((n) => ({
      ...n,
      narrative: cleanNarrativeLabel(n.narrative_tag ?? n.shift_type),
    }));
  }, [narratives]);

  return (
    <div style={{ height: 'calc(100vh - 64px)', overflowY: 'auto' }} className="panel-scroll">
      <div style={{ padding: '24px 32px 0' }}>
        <div style={{ display: 'flex', alignItems: 'baseline', gap: 12, marginBottom: 20 }}>
          <h1
            style={{
              fontFamily: 'var(--font-playfair-display)',
              fontSize: 28,
              fontWeight: 700,
              color: '#fff',
              margin: 0,
            }}
          >
            Narratives
          </h1>
          <span
            style={{
              fontSize: 11,
              color: '#555',
              letterSpacing: '0.1em',
              textTransform: 'uppercase',
            }}
          >
            Active narrative shifts
          </span>
        </div>

        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(4, 1fr)',
            gap: 1,
            marginBottom: 24,
            border: '1px solid rgba(255,255,255,0.06)',
            borderRadius: 6,
            overflow: 'hidden',
          }}
        >
          {[
            { label: 'ACTIVE SHIFTS', value: narrativeData?.active_shifts ?? 0, color: '#fff' },
            { label: 'NEGATIVE', value: narrativeData?.negative ?? 0, color: '#dc2626' },
            { label: 'POSITIVE', value: narrativeData?.positive ?? 0, color: '#16a34a' },
            { label: 'HIGH MAGNITUDE', value: narrativeData?.high_magnitude ?? 0, color: '#f59e0b' },
          ].map((stat, i) => (
            <div
              key={stat.label}
              style={{
                padding: '16px 20px',
                background: 'rgba(255,255,255,0.02)',
                borderRight: i < 3 ? '1px solid rgba(255,255,255,0.06)' : 'none',
              }}
            >
              <div
                style={{
                  fontSize: 10,
                  color: '#555',
                  letterSpacing: '0.1em',
                  marginBottom: 8,
                }}
              >
                {stat.label}
              </div>
              <div
                style={{
                  fontFamily: 'var(--font-ibm-plex-mono)',
                  fontSize: 32,
                  fontWeight: 700,
                  color: stat.color,
                  lineHeight: 1,
                }}
              >
                {stat.value}
              </div>
            </div>
          ))}
        </div>
      </div>

      {error ? (
        <div style={{ padding: '0 32px 32px' }}>
          <button
            onClick={loadData}
            className="text-sm text-[var(--accent)] hover:underline"
          >
            Failed to load — click to retry
          </button>
        </div>
      ) : loading ? (
        <div style={{ padding: '0 32px 32px' }} className="space-y-3">
          {[1, 2, 3].map((i) => <div key={i} className="skeleton-line w-2/3" />)}
        </div>
      ) : (
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: '1fr 340px',
            gap: 0,
            padding: '0 32px 32px',
            height: 'calc(100vh - 220px)',
            overflow: 'hidden',
          }}
        >
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 20,
              overflow: 'hidden',
              paddingRight: 24,
            }}
          >
            <div
              style={{
                background: 'rgba(255,255,255,0.02)',
                border: '1px solid rgba(255,255,255,0.06)',
                borderRadius: 6,
                padding: '20px',
              }}
            >
              <div
                style={{
                  fontSize: 10,
                  color: '#555',
                  letterSpacing: '0.1em',
                  marginBottom: 16,
                }}
              >
                SHIFT VOLUME BY ENTITY — TOP 10
              </div>
              <ResponsiveContainer width="100%" height={200}>
                <BarChart
                  data={chartData}
                  margin={{ top: 0, right: 0, bottom: 30, left: 0 }}
                  barSize={32}
                >
                  <XAxis
                    dataKey="name"
                    tick={{ fontSize: 10, fill: '#555', fontFamily: 'IBM Plex Mono' }}
                    axisLine={{ stroke: 'rgba(255,255,255,0.06)' }}
                    tickLine={false}
                    angle={0}
                    interval={0}
                  />
                  <YAxis
                    tick={{ fontSize: 10, fill: '#555', fontFamily: 'IBM Plex Mono' }}
                    axisLine={false}
                    tickLine={false}
                    domain={[0, 'dataMax + 1']}
                    width={24}
                  />
                  <CartesianGrid vertical={false} stroke="rgba(255,255,255,0.04)" />
                  <Tooltip
                    cursor={{ fill: 'rgba(255,255,255,0.04)' }}
                    contentStyle={{
                      background: '#111',
                      border: '1px solid rgba(255,255,255,0.12)',
                      borderRadius: 4,
                      fontSize: 11,
                    }}
                    labelStyle={{ color: '#fff', fontWeight: 600, marginBottom: 4 }}
                    itemStyle={{ color: '#999', fontSize: 10 }}
                  />
                  <Bar dataKey="negative" stackId="a" fill="#dc2626" radius={[0, 0, 0, 0]} />
                  <Bar dataKey="positive" stackId="a" fill="#16a34a" radius={[3, 3, 0, 0]} />
                </BarChart>
              </ResponsiveContainer>
            </div>

            <div style={{ display: 'flex', gap: 4 }}>
              {FILTER_TABS.map((f) => {
                const active = activeFilter === f.value;
                return (
                  <button
                    key={f.value}
                    onClick={() => setFilter(f.value)}
                    style={{
                      padding: '5px 12px',
                      fontSize: 10,
                      letterSpacing: '0.08em',
                      background: active ? '#dc2626' : 'rgba(255,255,255,0.04)',
                      color: active ? '#fff' : '#666',
                      border: '1px solid',
                      borderColor: active ? '#dc2626' : 'rgba(255,255,255,0.08)',
                      borderRadius: 3,
                      cursor: 'pointer',
                      transition: 'all 150ms ease',
                    }}
                  >
                    {f.label}
                  </button>
                );
              })}
            </div>

            <div style={{ flex: 1, overflowY: 'auto' }} className="panel-scroll">
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: '1fr 120px 100px 80px 80px',
                  gap: 0,
                  padding: '8px 12px',
                  borderBottom: '1px solid rgba(255,255,255,0.06)',
                  marginBottom: 4,
                }}
              >
                {['NARRATIVE', 'ENTITY', 'TYPE', 'MAG', 'DETECTED'].map((h) => (
                  <div key={h} style={{ fontSize: 9, color: '#444', letterSpacing: '0.1em' }}>
                    {h}
                  </div>
                ))}
              </div>
              {filteredNarratives.map((n) => {
                const neg = isNegative(n.shift_type);
                const pos = isPositive(n.shift_type);
                const badgeBg = neg
                  ? 'rgba(220,38,38,0.15)'
                  : pos
                    ? 'rgba(22,163,74,0.15)'
                    : 'rgba(255,255,255,0.08)';
                const badgeColor = neg ? '#dc2626' : pos ? '#16a34a' : '#888';
                return (
                  <div
                    key={n.id}
                    style={{
                      display: 'grid',
                      gridTemplateColumns: '1fr 120px 100px 80px 80px',
                      gap: 0,
                      padding: '10px 12px',
                      borderBottom: '1px solid rgba(255,255,255,0.04)',
                      cursor: 'pointer',
                      transition: 'background 150ms',
                    }}
                    onMouseEnter={(e) => {
                      e.currentTarget.style.background = 'rgba(255,255,255,0.03)';
                    }}
                    onMouseLeave={(e) => {
                      e.currentTarget.style.background = 'transparent';
                    }}
                  >
                    <div
                      style={{
                        fontSize: 12,
                        color: '#e5e5e5',
                        fontWeight: 500,
                        paddingRight: 12,
                      }}
                    >
                      {n.narrative}
                    </div>
                    <div style={{ fontSize: 11, color: '#888' }}>{n.entity_name}</div>
                    <div>
                      <span
                        style={{
                          fontSize: 9,
                          fontWeight: 700,
                          padding: '2px 6px',
                          borderRadius: 2,
                          background: badgeBg,
                          color: badgeColor,
                          letterSpacing: '0.06em',
                        }}
                      >
                        {(n.shift_type ?? 'NEUTRAL').toUpperCase()}
                      </span>
                    </div>
                    <div
                      style={{
                        fontFamily: 'IBM Plex Mono',
                        fontSize: 11,
                        color: '#666',
                      }}
                    >
                      {n.magnitude
                        ? `${n.magnitude > 0 ? '+' : ''}${n.magnitude.toFixed(1)}\u03C3`
                        : '—'}
                    </div>
                    <div style={{ fontSize: 10, color: '#444' }}>
                      {n.detected_at ? timeAgo(n.detected_at) : '—'}
                    </div>
                  </div>
                );
              })}
              {filteredNarratives.length === 0 && (
                <div style={{ fontSize: 12, color: '#444', padding: '16px 12px' }}>
                  No shifts match this filter.
                </div>
              )}
            </div>
          </div>

          <div
            style={{
              borderLeft: '1px solid rgba(255,255,255,0.06)',
              paddingLeft: 24,
              display: 'flex',
              flexDirection: 'column',
              gap: 0,
              overflowY: 'auto',
            }}
            className="panel-scroll"
          >
            <div
              style={{
                fontSize: 10,
                color: '#555',
                letterSpacing: '0.1em',
                paddingBottom: 14,
                borderBottom: '1px solid rgba(255,255,255,0.06)',
                marginBottom: 16,
                position: 'sticky',
                top: 0,
                background: 'var(--background)',
                paddingTop: 4,
              }}
            >
              TOP NARRATIVES
            </div>
            {topNarratives.map((n) => {
              const neg = isNegative(n.shift_type);
              const pos = isPositive(n.shift_type);
              const badgeBg = neg
                ? 'rgba(220,38,38,0.15)'
                : pos
                  ? 'rgba(22,163,74,0.15)'
                  : 'rgba(255,255,255,0.06)';
              const badgeColor = neg ? '#dc2626' : pos ? '#16a34a' : '#666';
              return (
                <div
                  key={n.id}
                  style={{
                    paddingBottom: 16,
                    marginBottom: 16,
                    borderBottom: '1px solid rgba(255,255,255,0.04)',
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'flex-start',
                      marginBottom: 6,
                    }}
                  >
                    <span
                      style={{
                        fontSize: 13,
                        fontWeight: 600,
                        color: '#e5e5e5',
                        flex: 1,
                        paddingRight: 8,
                      }}
                    >
                      {n.entity_name}
                    </span>
                    <span
                      style={{
                        fontSize: 9,
                        fontWeight: 700,
                        padding: '2px 6px',
                        borderRadius: 2,
                        whiteSpace: 'nowrap',
                        background: badgeBg,
                        color: badgeColor,
                        letterSpacing: '0.06em',
                      }}
                    >
                      {(n.shift_type ?? 'NEUTRAL').toUpperCase()}
                    </span>
                  </div>
                  <div style={{ fontSize: 11, color: '#666', lineHeight: 1.5 }}>
                    {n.narrative || 'Narrative shift detected'}
                  </div>
                  {n.magnitude !== undefined && n.magnitude !== null && (
                    <div
                      style={{
                        fontFamily: 'IBM Plex Mono',
                        fontSize: 10,
                        color: '#444',
                        marginTop: 4,
                      }}
                    >
                      {`${n.magnitude > 0 ? '+' : ''}${n.magnitude.toFixed(2)}\u03C3 magnitude`}
                    </div>
                  )}
                </div>
              );
            })}
            {narrativeShifts.length === 0 && (
              <div style={{ fontSize: 12, color: '#333', paddingTop: 8 }}>
                No narrative shifts detected
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
