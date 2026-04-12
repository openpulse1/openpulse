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
  Cell,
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

interface NarrativeArticle {
  id: string;
  title: string;
  url: string | null;
  source_name: string;
  published_at: string;
}

function shiftLabel(type: string): string {
  if (type.includes('positive')) return 'POSITIVE';
  if (type.includes('negative')) return 'NEGATIVE';
  if (type.includes('recovery')) return 'RECOVERY';
  if (type.includes('decline')) return 'DECLINE';
  return type.replace(/_/g, ' ').toUpperCase();
}

function shiftColor(type: string): string {
  if (type.includes('positive') || type.includes('recovery')) return 'var(--positive)';
  if (type.includes('negative') || type.includes('decline')) return 'var(--negative)';
  return 'var(--ink-secondary)';
}

function timeAgo(dateStr: string): string {
  const diff = Date.now() - new Date(dateStr).getTime();
  const mins = Math.floor(diff / 60_000);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

function getNarrativeDescription(narrative: NarrativeShift): string {
  const entity = narrative.entity_name || 'This entity';
  const type = narrative.shift_type || '';
  const mag = narrative.magnitude?.toFixed(1) || '0.0';
  const sources = narrative.source_count || 1;
  const detected = narrative.detected_at
    ? new Date(narrative.detected_at).toLocaleDateString('en-ZA')
    : 'recently';

  if (type.includes('negative') || type.includes('decline')) {
    return `${entity} is experiencing a negative sentiment shift of ${mag}σ magnitude, detected on ${detected}. This signal is driven by ${sources} source${sources > 1 ? 's' : ''} and indicates a significant change in how ${entity} is being covered in South African media.`;
  }
  return `${entity} is experiencing a positive sentiment shift of ${mag}σ magnitude, detected on ${detected}. This signal is driven by ${sources} source${sources > 1 ? 's' : ''} and reflects growing positive coverage in South African media.`;
}

function NarrativeArticles({ entityId }: { entityId: string }) {
  const [articles, setArticles] = useState<NarrativeArticle[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    fetch(`/api/dashboard/narrative-articles?entity_id=${entityId}`)
      .then((r) => r.json())
      .then((data) => { setArticles(data || []); setLoading(false); })
      .catch(() => setLoading(false));
  }, [entityId]);

  if (loading) return <p style={{ fontSize: '12px', color: 'var(--ink-muted)' }}>Loading sources...</p>;
  if (!articles.length) return <p style={{ fontSize: '12px', color: 'var(--ink-muted)' }}>No articles found for this narrative.</p>;

  return (
    <div>
      <p style={{
        fontSize: '10px',
        letterSpacing: '0.12em',
        textTransform: 'uppercase',
        color: 'var(--ink-muted)',
        marginBottom: '8px',
      }}>
        DRIVING ARTICLES
      </p>
      {articles.slice(0, 6).map((a) => (
        <div key={a.id} style={{
          padding: '8px 0',
          borderBottom: '1px solid var(--border)',
        }}>
          <a href={a.url || '#'} target="_blank" rel="noopener noreferrer" style={{
            fontSize: '13px',
            color: 'var(--ink)',
            textDecoration: 'none',
            display: 'block',
            marginBottom: '2px',
          }}>{a.title}</a>
          <span style={{
            fontSize: '11px',
            color: 'var(--ink-muted)',
            fontFamily: 'var(--font-mono)',
          }}>
            {a.source_name} · {new Date(a.published_at).toLocaleDateString('en-ZA')}
          </span>
        </div>
      ))}
    </div>
  );
}

function NarrativeVolumeChart({ narratives }: { narratives: NarrativeShift[] }) {
  const data = useMemo(() => {
    const counts = new Map<string, { entity: string; negative: number; positive: number }>();
    for (const n of narratives) {
      const name = n.entity_name || 'Unknown';
      const row = counts.get(name) ?? { entity: name, negative: 0, positive: 0 };
      const type = (n.shift_type || '').toLowerCase();
      if (type.includes('negative') || type.includes('decline')) row.negative++;
      else row.positive++;
      counts.set(name, row);
    }
    return Array.from(counts.values())
      .sort((a, b) => (b.negative + b.positive) - (a.negative + a.positive))
      .slice(0, 10);
  }, [narratives]);

  if (data.length === 0) return null;

  return (
    <div style={{
      marginBottom: '24px',
      padding: '16px',
      border: '1px solid var(--border)',
      background: 'var(--bg-surface)',
    }}>
      <h3 style={{
        fontSize: '10px',
        letterSpacing: '0.12em',
        textTransform: 'uppercase',
        color: 'var(--ink-muted)',
        fontFamily: 'var(--font-mono)',
        marginBottom: '12px',
      }}>
        SHIFT VOLUME BY ENTITY (TOP 10)
      </h3>
      <ResponsiveContainer width="100%" height={220}>
        <BarChart data={data} margin={{ top: 8, right: 16, bottom: 8, left: 0 }}>
          <CartesianGrid stroke="var(--border)" strokeDasharray="2 4" vertical={false} />
          <XAxis
            dataKey="entity"
            tick={{ fontSize: 10, fontFamily: 'var(--font-mono)', fill: 'var(--ink-muted)' }}
            stroke="var(--border)"
            interval={0}
            angle={-25}
            textAnchor="end"
            height={60}
          />
          <YAxis
            allowDecimals={false}
            tick={{ fontSize: 10, fontFamily: 'var(--font-mono)', fill: 'var(--ink-muted)' }}
            stroke="var(--border)"
          />
          <Tooltip
            contentStyle={{
              background: 'var(--bg-surface)',
              border: '1px solid var(--border)',
              fontSize: '11px',
              fontFamily: 'var(--font-mono)',
            }}
          />
          <Bar dataKey="negative" stackId="a" fill="var(--negative)">
            {data.map((_, i) => <Cell key={`n-${i}`} fill="var(--negative)" />)}
          </Bar>
          <Bar dataKey="positive" stackId="a" fill="var(--positive)">
            {data.map((_, i) => <Cell key={`p-${i}`} fill="var(--positive)" />)}
          </Bar>
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}

export default function NarrativesPage() {
  const [narratives, setNarratives] = useState<NarrativeShift[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [filter, setFilter] = useState<'all' | 'negative' | 'positive' | 'high'>('all');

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

  return (
    <div>
      <h1 className="font-display text-2xl font-semibold text-[var(--ink)] mb-1">Narratives</h1>
      <p className="text-sm text-[var(--ink-muted)] mb-4">Active narrative shifts detected across monitored entities</p>

      {error ? (
        <button onClick={loadData} className="text-sm text-[var(--accent)] hover:underline">
          Failed to load — click to retry
        </button>
      ) : loading ? (
        <div className="space-y-3">
          {[1, 2, 3].map((i) => <div key={i} className="skeleton-line w-2/3" />)}
        </div>
      ) : narratives.length === 0 ? (
        <div>
          <p className="text-sm text-[var(--ink-muted)]">
            No active narrative shifts detected.
          </p>
          <p className="text-sm text-[var(--ink-muted)] mt-1">
            The pipeline monitors for emerging narratives every 2 hours.
          </p>
        </div>
      ) : (() => {
        const negativeCount = narratives.filter((n) =>
          (n.shift_type || '').toLowerCase().includes('negative') ||
          (n.shift_type || '').toLowerCase().includes('decline')
        ).length;
        const positiveCount = narratives.length - negativeCount;
        const highMagnitude = narratives.filter((n) => (n.magnitude || 0) >= 1.5).length;

        const filteredNarratives = narratives.filter((n) => {
          if (filter === 'all') return true;
          if (filter === 'negative') return (n.shift_type || '').toLowerCase().includes('negative') || (n.shift_type || '').toLowerCase().includes('decline');
          if (filter === 'positive') return (n.shift_type || '').toLowerCase().includes('positive') || (n.shift_type || '').toLowerCase().includes('recovery');
          if (filter === 'high') return (n.magnitude || 0) >= 1.5;
          return true;
        });

        return (
        <div>
          {/* Summary stat bar */}
          <div style={{
            display: 'flex',
            gap: '32px',
            padding: '12px 0',
            borderBottom: '1px solid var(--border)',
            marginBottom: '16px',
          }}>
            {([
              [narratives.length, 'ACTIVE SHIFTS'],
              [negativeCount, 'NEGATIVE'],
              [positiveCount, 'POSITIVE'],
              [highMagnitude, 'HIGH MAGNITUDE (\u22651.5\u03C3)'],
            ] as [number, string][]).map(([val, label]) => (
              <div key={label}>
                <span style={{
                  fontFamily: 'var(--font-mono)',
                  fontSize: '20px',
                  color: 'var(--ink)',
                  display: 'block',
                }}>{val}</span>
                <span style={{
                  fontSize: '10px',
                  letterSpacing: '0.12em',
                  textTransform: 'uppercase',
                  color: 'var(--ink-muted)',
                }}>{label}</span>
              </div>
            ))}
          </div>

          {/* Volume chart — shifts per entity */}
          <NarrativeVolumeChart narratives={narratives} />

          {/* Filter buttons */}
          <div style={{ display: 'flex', gap: '8px', marginBottom: '24px' }}>
            {(['all', 'negative', 'positive', 'high'] as const).map((f) => (
              <button
                key={f}
                onClick={() => setFilter(f)}
                style={{
                  padding: '4px 12px',
                  fontSize: '11px',
                  letterSpacing: '0.1em',
                  textTransform: 'uppercase',
                  border: '1px solid var(--border)',
                  background: filter === f ? 'var(--accent)' : 'transparent',
                  color: filter === f ? '#FAFAF8' : 'var(--ink-muted)',
                  cursor: 'pointer',
                  transition: 'all 0.15s ease',
                }}
              >
                {f === 'high' ? 'HIGH (\u22651.5\u03C3)' : f.toUpperCase()}
              </button>
            ))}
          </div>

          <div className="flex items-center border-b border-[var(--border-strong)] pb-2">
            <span className="label-caps flex-1">NARRATIVE</span>
            <span className="label-caps w-36">ENTITY</span>
            <span className="label-caps w-28 text-right">TYPE</span>
            <span className="label-caps w-40 text-right pr-2">MAGNITUDE</span>
            <span className="label-caps w-20 text-right">SOURCES</span>
            <span className="label-caps w-24 text-right">DETECTED</span>
          </div>
          {filteredNarratives.map((n) => (
            <div key={n.id}>
              <div
                onClick={() => setExpandedId(expandedId === n.id ? null : n.id)}
                style={{ cursor: 'pointer' }}
                className="flex items-center py-3 border-b border-[var(--border)] hover:bg-[var(--bg-elevated)] transition-colors"
              >
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-medium text-[var(--ink)] truncate">
                    {cleanNarrativeLabel(n.narrative_tag ?? n.shift_type)}
                  </p>
                </div>
                <span className="text-sm text-[var(--ink-secondary)] w-36 truncate">{n.entity_name}</span>
                <span className="w-28 text-right">
                  <span
                    className="text-[0.625rem] font-medium tracking-[0.1em] uppercase border px-1.5 py-0.5 inline-block"
                    style={{ color: shiftColor(n.shift_type), borderColor: shiftColor(n.shift_type), borderRadius: '2px' }}
                  >
                    {shiftLabel(n.shift_type)}
                  </span>
                </span>
                <div className="w-40 pr-2 flex items-center justify-end gap-2">
                  <div style={{
                    flex: 1,
                    maxWidth: '80px',
                    height: '6px',
                    background: 'var(--border)',
                    borderRadius: '2px',
                    overflow: 'hidden',
                    position: 'relative',
                  }}>
                    <div style={{
                      position: 'absolute',
                      left: 0,
                      top: 0,
                      bottom: 0,
                      width: `${Math.min(100, (Math.abs(n.magnitude) / 3) * 100)}%`,
                      background: shiftColor(n.shift_type),
                      transition: 'width 0.4s ease',
                    }} />
                  </div>
                  <span className="font-mono text-sm font-medium" style={{
                    color: shiftColor(n.shift_type),
                    minWidth: '48px',
                    textAlign: 'right',
                  }}>
                    {n.magnitude > 0 ? '+' : ''}{n.magnitude.toFixed(1)}&sigma;
                  </span>
                </div>
                <span className="font-mono text-sm text-[var(--ink-secondary)] w-20 text-right">
                  {n.source_count}
                </span>
                <span className="text-sm text-[var(--ink-muted)] w-24 text-right">
                  {timeAgo(n.detected_at)}
                </span>
              </div>
              {expandedId === n.id && (
                <div style={{
                  padding: '16px 0 24px 0',
                  borderBottom: '1px solid var(--border)',
                  background: 'var(--bg-elevated)',
                }}>
                  <div style={{ padding: '0 16px' }}>
                    <p style={{
                      fontSize: '13px',
                      color: 'var(--ink-secondary)',
                      lineHeight: 1.7,
                      marginBottom: '16px',
                    }}>
                      {getNarrativeDescription(n)}
                    </p>
                    <NarrativeArticles entityId={n.entity_id} />
                  </div>
                </div>
              )}
            </div>
          ))}
        </div>
        );
      })()}
    </div>
  );
}
