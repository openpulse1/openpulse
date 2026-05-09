'use client';

import Link from 'next/link';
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

interface EvidenceArticle {
  id: string;
  title: string;
  url: string | null;
  source_name: string;
  published_at: string | null;
  created_at: string | null;
  platform: string | null;
  matched_entity: string | null;
}

interface NarrativeShift {
  id: string;
  entity_id: string;
  entity_name: string;
  detected_at: string | null;
  shift_type: string | null;
  magnitude: number;
  baseline_score: number;
  current_score: number;
  narrative_tag: string | null;
  source_count: number;
  is_watchlist?: boolean;
  lifecycle?: 'New' | 'Active' | 'Historical';
  status?: string;
  why_this_matters?: string;
  watchpoint?: string;
  evidence_articles?: EvidenceArticle[];
}

type NarrativeDisplay = NarrativeShift & { narrative: string };
type FilterValue = 'all' | 'negative' | 'positive' | 'high';

const FILTER_TABS: Array<{ label: string; value: FilterValue }> = [
  { label: 'ALL', value: 'all' },
  { label: 'NEGATIVE', value: 'negative' },
  { label: 'POSITIVE', value: 'positive' },
  { label: 'HIGH (\u22651.5\u03A3)', value: 'high' },
];

function timeAgo(dateStr: string | null): string {
  if (!dateStr) return '-';
  const diff = Date.now() - new Date(dateStr).getTime();
  const mins = Math.max(0, Math.floor(diff / 60_000));
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

function formatDate(dateStr: string | null): string {
  if (!dateStr) return 'Date unavailable';
  return new Intl.DateTimeFormat('en-ZA', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(dateStr));
}

function isNegative(type: string | null): boolean {
  const t = (type || '').toLowerCase();
  return t.includes('negative') || t.includes('decline') || t.includes('risk');
}

function isPositive(type: string | null): boolean {
  const t = (type || '').toLowerCase();
  return t.includes('positive') || t.includes('recovery');
}

function withNarrativeLabel(narrative: NarrativeShift): NarrativeDisplay {
  return {
    ...narrative,
    narrative: cleanNarrativeLabel(narrative.narrative_tag ?? narrative.shift_type ?? 'Narrative shift'),
  };
}

function pulseHref(narrative: NarrativeDisplay): string {
  const prompt = `Explain this narrative shift around ${narrative.entity_name} using OpenPulse evidence.`;
  return `/dashboard/agent?prompt=${encodeURIComponent(prompt)}`;
}

function badgeStyle(type: string | null) {
  const neg = isNegative(type);
  const pos = isPositive(type);
  return {
    background: neg ? 'rgba(220,38,38,0.15)' : pos ? 'rgba(22,163,74,0.15)' : 'rgba(255,255,255,0.08)',
    color: neg ? '#dc2626' : pos ? '#16a34a' : '#888',
  };
}

function lifecycleStyle(lifecycle: NarrativeShift['lifecycle']) {
  if (lifecycle === 'New') return { color: '#f59e0b', background: 'rgba(245,158,11,0.12)' };
  if (lifecycle === 'Active') return { color: '#16a34a', background: 'rgba(22,163,74,0.12)' };
  return { color: '#666', background: 'rgba(255,255,255,0.06)' };
}

function NarrativeCard({ narrative }: { narrative: NarrativeDisplay }) {
  const badge = badgeStyle(narrative.shift_type);
  const lifecycle = lifecycleStyle(narrative.lifecycle);
  const evidence = narrative.evidence_articles ?? [];

  return (
    <div
      style={{
        border: '1px solid rgba(255,255,255,0.06)',
        borderRadius: 6,
        background: 'rgba(255,255,255,0.02)',
        padding: 16,
      }}
    >
      <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start', justifyContent: 'space-between' }}>
        <div style={{ minWidth: 0 }}>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 8 }}>
            <span
              style={{
                fontSize: 9,
                fontWeight: 700,
                padding: '2px 6px',
                borderRadius: 2,
                background: badge.background,
                color: badge.color,
                letterSpacing: '0.06em',
              }}
            >
              {(narrative.shift_type ?? 'NEUTRAL').toUpperCase()}
            </span>
            <span
              style={{
                fontSize: 9,
                fontWeight: 700,
                padding: '2px 6px',
                borderRadius: 2,
                background: lifecycle.background,
                color: lifecycle.color,
                letterSpacing: '0.06em',
              }}
            >
              {(narrative.lifecycle ?? 'Historical').toUpperCase()}
            </span>
            {narrative.is_watchlist && (
              <span
                style={{
                  fontSize: 9,
                  color: '#dc2626',
                  letterSpacing: '0.08em',
                  textTransform: 'uppercase',
                }}
              >
                Watchlist
              </span>
            )}
          </div>
          <div style={{ fontSize: 14, color: '#e5e5e5', fontWeight: 600, lineHeight: 1.35 }}>
            {narrative.narrative}
          </div>
          <div style={{ fontSize: 11, color: '#777', marginTop: 6 }}>
            {narrative.entity_name} / {narrative.source_count || 0} source
            {narrative.source_count === 1 ? '' : 's'} / {timeAgo(narrative.detected_at)}
          </div>
        </div>

        <div
          style={{
            fontFamily: 'IBM Plex Mono',
            fontSize: 12,
            color: '#666',
            whiteSpace: 'nowrap',
            paddingTop: 2,
          }}
        >
          {narrative.magnitude ? `${narrative.magnitude > 0 ? '+' : ''}${narrative.magnitude.toFixed(1)}\u03C3` : '-'}
        </div>
      </div>

      <div
        style={{
          display: 'grid',
          gridTemplateColumns: '1fr 1fr',
          gap: 12,
          marginTop: 14,
        }}
      >
        <div>
          <div style={{ fontSize: 9, color: '#444', letterSpacing: '0.1em', marginBottom: 5 }}>
            WHY THIS MATTERS
          </div>
          <p style={{ margin: 0, fontSize: 11, color: '#888', lineHeight: 1.55 }}>
            {narrative.why_this_matters ?? 'This shift may affect the operating context around tracked entities.'}
          </p>
        </div>
        <div>
          <div style={{ fontSize: 9, color: '#444', letterSpacing: '0.1em', marginBottom: 5 }}>
            WATCHPOINT
          </div>
          <p style={{ margin: 0, fontSize: 11, color: '#888', lineHeight: 1.55 }}>
            {narrative.watchpoint ?? 'Monitor whether this shift continues across more sources.'}
          </p>
        </div>
      </div>

      <div
        style={{
          marginTop: 14,
          paddingTop: 12,
          borderTop: '1px solid rgba(255,255,255,0.06)',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
            marginBottom: 8,
          }}
        >
          <div style={{ fontSize: 9, color: '#444', letterSpacing: '0.1em' }}>
            EVIDENCE ARTICLES
          </div>
          <Link
            href={pulseHref(narrative)}
            style={{
              fontSize: 10,
              color: '#dc2626',
              letterSpacing: '0.06em',
              textTransform: 'uppercase',
              whiteSpace: 'nowrap',
            }}
          >
            Ask PULSE about this
          </Link>
        </div>

        {evidence.length > 0 ? (
          <div style={{ display: 'grid', gap: 8 }}>
            {evidence.slice(0, 5).map((article) => (
              <a
                key={article.id}
                href={article.url ?? undefined}
                target={article.url ? '_blank' : undefined}
                rel={article.url ? 'noreferrer' : undefined}
                style={{
                  display: 'block',
                  padding: '9px 10px',
                  border: '1px solid rgba(255,255,255,0.05)',
                  borderRadius: 4,
                  background: 'rgba(0,0,0,0.16)',
                  textDecoration: 'none',
                }}
              >
                <div style={{ fontSize: 11, color: '#d4d4d4', lineHeight: 1.4 }}>{article.title}</div>
                <div style={{ fontSize: 10, color: '#555', marginTop: 5 }}>
                  {article.source_name} / {formatDate(article.published_at ?? article.created_at)}
                  {article.platform ? ` / ${article.platform}` : ''}
                  {article.matched_entity ? ` / ${article.matched_entity}` : ''}
                </div>
              </a>
            ))}
          </div>
        ) : (
          <div style={{ fontSize: 11, color: '#555' }}>No evidence articles linked yet.</div>
        )}
      </div>
    </div>
  );
}

export default function NarrativesPage() {
  const [narratives, setNarratives] = useState<NarrativeShift[]>([]);
  const [watchlistNarratives, setWatchlistNarratives] = useState<NarrativeShift[]>([]);
  const [widerEnvironment, setWiderEnvironment] = useState<NarrativeShift[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [filter, setFilter] = useState<FilterValue>('all');

  const loadData = () => {
    setLoading(true);
    setError(false);
    fetch('/api/dashboard/narratives')
      .then((r) => r.json())
      .then((data) => {
        const allNarratives = Array.isArray(data.narratives) ? data.narratives : [];
        setNarratives(allNarratives);
        setWatchlistNarratives(
          Array.isArray(data.watchlist_narratives)
            ? data.watchlist_narratives
            : allNarratives.filter((n: NarrativeShift) => n.is_watchlist)
        );
        setWiderEnvironment(
          Array.isArray(data.wider_environment)
            ? data.wider_environment
            : allNarratives.filter((n: NarrativeShift) => !n.is_watchlist)
        );
        setLoading(false);
      })
      .catch(() => {
        setError(true);
        setLoading(false);
      });
  };

  useEffect(() => {
    loadData();
  }, []);

  const narrativeData = useMemo(() => {
    const negative = narratives.filter((n) => isNegative(n.shift_type)).length;
    const positive = narratives.filter((n) => isPositive(n.shift_type)).length;
    const high_magnitude = narratives.filter((n) => Math.abs(n.magnitude || 0) >= 1.5).length;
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
      .sort((a, b) => b.negative + b.positive - (a.negative + a.positive))
      .slice(0, 10);
  }, [narratives]);

  const filterNarratives = (items: NarrativeShift[]) => {
    return items
      .filter((n) => {
        if (filter === 'all') return true;
        if (filter === 'negative') return isNegative(n.shift_type);
        if (filter === 'positive') return isPositive(n.shift_type);
        if (filter === 'high') return Math.abs(n.magnitude || 0) >= 1.5;
        return true;
      })
      .map(withNarrativeLabel);
  };

  const filteredWatchlist = useMemo(() => filterNarratives(watchlistNarratives), [watchlistNarratives, filter]);
  const filteredWider = useMemo(() => filterNarratives(widerEnvironment), [widerEnvironment, filter]);
  const topNarratives = useMemo(() => narratives.slice(0, 8).map(withNarrativeLabel), [narratives]);

  return (
    <div style={{ height: 'calc(100vh - 64px)', overflowY: 'auto' }} className="panel-scroll pr-4">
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
            Movement around tracked entities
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
            { label: 'ACTIVE SHIFTS', value: narrativeData.active_shifts, color: '#fff' },
            { label: 'NEGATIVE', value: narrativeData.negative, color: '#dc2626' },
            { label: 'POSITIVE', value: narrativeData.positive, color: '#16a34a' },
            { label: 'HIGH MAGNITUDE', value: narrativeData.high_magnitude, color: '#f59e0b' },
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
          <button onClick={loadData} className="text-sm text-[var(--accent)] hover:underline">
            Failed to load - click to retry
          </button>
        </div>
      ) : loading ? (
        <div style={{ padding: '0 32px 32px' }} className="space-y-3">
          {[1, 2, 3].map((i) => (
            <div key={i} className="skeleton-line w-2/3" />
          ))}
        </div>
      ) : (
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'minmax(0, 1fr) 340px',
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
              minWidth: 0,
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
                SHIFT VOLUME BY ENTITY - TOP 10
              </div>
              <ResponsiveContainer width="100%" height={200}>
                <BarChart data={chartData} margin={{ top: 0, right: 0, bottom: 30, left: 0 }} barSize={32}>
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

            <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
              {FILTER_TABS.map((f) => {
                const active = filter === f.value;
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

            <div style={{ flex: 1, overflowY: 'auto', paddingRight: 8 }} className="panel-scroll">
              <section style={{ marginBottom: 24 }}>
                <div style={{ marginBottom: 12 }}>
                  <div style={{ fontSize: 10, color: '#555', letterSpacing: '0.1em', marginBottom: 4 }}>
                    WATCHLIST NARRATIVES
                  </div>
                  <p style={{ margin: 0, fontSize: 12, color: '#777' }}>
                    Narratives driven by or affecting your tracked entities.
                  </p>
                </div>

                {watchlistNarratives.length === 0 ? (
                  <div
                    style={{
                      border: '1px solid rgba(255,255,255,0.06)',
                      borderRadius: 6,
                      background: 'rgba(255,255,255,0.02)',
                      padding: 16,
                    }}
                  >
                    <div style={{ fontSize: 12, color: '#e5e5e5', marginBottom: 6 }}>
                      No watchlist narratives detected yet.
                    </div>
                    <div style={{ fontSize: 11, color: '#666' }}>
                      Add entities on the Entities page to monitor narrative movement.
                    </div>
                  </div>
                ) : filteredWatchlist.length > 0 ? (
                  <div style={{ display: 'grid', gap: 12 }}>
                    {filteredWatchlist.map((narrative) => (
                      <NarrativeCard key={narrative.id} narrative={narrative} />
                    ))}
                  </div>
                ) : (
                  <div style={{ fontSize: 12, color: '#444', padding: '16px 0' }}>
                    No watchlist narratives match this filter.
                  </div>
                )}
              </section>

              {widerEnvironment.length > 0 && (
                <section>
                  <div style={{ marginBottom: 12 }}>
                    <div style={{ fontSize: 10, color: '#555', letterSpacing: '0.1em', marginBottom: 4 }}>
                      WIDER ENVIRONMENT
                    </div>
                    <p style={{ margin: 0, fontSize: 12, color: '#777' }}>
                      Other active narrative movement across the OpenPulse environment.
                    </p>
                  </div>

                  {filteredWider.length > 0 ? (
                    <div style={{ display: 'grid', gap: 12 }}>
                      {filteredWider.map((narrative) => (
                        <NarrativeCard key={narrative.id} narrative={narrative} />
                      ))}
                    </div>
                  ) : (
                    <div style={{ fontSize: 12, color: '#444', padding: '16px 0' }}>
                      No wider environment shifts match this filter.
                    </div>
                  )}
                </section>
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
              const badge = badgeStyle(n.shift_type);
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
                        background: badge.background,
                        color: badge.color,
                        letterSpacing: '0.06em',
                      }}
                    >
                      {(n.shift_type ?? 'NEUTRAL').toUpperCase()}
                    </span>
                  </div>
                  <div style={{ fontSize: 11, color: '#666', lineHeight: 1.5 }}>
                    {n.narrative || 'Narrative shift detected'}
                  </div>
                  {n.is_watchlist && (
                    <div style={{ fontSize: 9, color: '#dc2626', letterSpacing: '0.08em', marginTop: 6 }}>
                      WATCHLIST
                    </div>
                  )}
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
            {narratives.length === 0 && (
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
