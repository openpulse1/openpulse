'use client';

import Link from 'next/link';
import { useEffect, useMemo, useState } from 'react';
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

function filterNarratives(items: NarrativeShift[], filter: FilterValue): NarrativeDisplay[] {
  return items
    .filter((narrative) => {
      if (filter === 'all') return true;
      if (filter === 'negative') return isNegative(narrative.shift_type);
      if (filter === 'positive') return isPositive(narrative.shift_type);
      if (filter === 'high') return Math.abs(narrative.magnitude || 0) >= 1.5;
      return true;
    })
    .map(withNarrativeLabel);
}

function pulseHref(narrative: NarrativeDisplay): string {
  const prompt = `Explain this narrative shift around ${narrative.entity_name} using OpenPulse evidence.`;
  return `/dashboard/agent?prompt=${encodeURIComponent(prompt)}`;
}

function badgeStyle(type: string | null) {
  const neg = isNegative(type);
  const pos = isPositive(type);
  return {
    background: neg ? 'rgba(200,55,26,0.14)' : pos ? 'rgba(26,107,60,0.14)' : 'var(--bg-elevated)',
    color: neg ? 'var(--negative)' : pos ? 'var(--positive)' : 'var(--ink-muted)',
  };
}

function lifecycleStyle(lifecycle: NarrativeShift['lifecycle']) {
  if (lifecycle === 'New') return { color: 'var(--warning)', background: 'rgba(181,114,10,0.12)' };
  if (lifecycle === 'Active') return { color: 'var(--positive)', background: 'rgba(26,107,60,0.12)' };
  return { color: 'var(--ink-muted)', background: 'var(--bg-elevated)' };
}

function DirectionBadge({ type }: { type: string | null }) {
  const badge = badgeStyle(type);
  return (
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
      {(type ?? 'NEUTRAL').toUpperCase()}
    </span>
  );
}

function NarrativeCard({ narrative }: { narrative: NarrativeDisplay }) {
  const lifecycle = lifecycleStyle(narrative.lifecycle);
  const evidence = narrative.evidence_articles ?? [];

  return (
    <article
      style={{
        border: '1px solid var(--border)',
        borderRadius: 6,
        background: 'var(--bg-surface)',
        padding: 20,
      }}
    >
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'minmax(0, 1fr) auto',
          gap: 22,
          alignItems: 'start',
        }}
      >
        <div style={{ minWidth: 0 }}>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 9 }}>
            <DirectionBadge type={narrative.shift_type} />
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
                  color: 'var(--accent)',
                  letterSpacing: '0.08em',
                  textTransform: 'uppercase',
                }}
              >
                Watchlist
              </span>
            )}
          </div>
          <div style={{ fontSize: 12, color: 'var(--ink-muted)', marginBottom: 5 }}>
            {narrative.entity_name}
          </div>
          <h3
            style={{
              margin: 0,
              fontSize: 16,
              color: 'var(--ink)',
              fontWeight: 650,
              lineHeight: 1.35,
            }}
          >
            {narrative.narrative}
          </h3>
        </div>

        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(3, auto)',
            gap: 14,
            alignItems: 'start',
            whiteSpace: 'nowrap',
          }}
        >
          {[
            {
              label: 'MAG',
              value: narrative.magnitude
                ? `${narrative.magnitude > 0 ? '+' : ''}${narrative.magnitude.toFixed(1)}\u03C3`
                : '-',
            },
            { label: 'SOURCES', value: narrative.source_count || 0 },
            { label: 'DETECTED', value: timeAgo(narrative.detected_at) },
          ].map((item) => (
            <div key={item.label} style={{ textAlign: 'right' }}>
              <div style={{ fontSize: 9, color: 'var(--ink-muted)', letterSpacing: '0.1em', marginBottom: 4 }}>
                {item.label}
              </div>
              <div
                style={{
                  fontFamily: 'var(--font-ibm-plex-mono)',
                  fontSize: 12,
                  color: 'var(--ink-secondary)',
                }}
              >
                {item.value}
              </div>
            </div>
          ))}
        </div>
      </div>

      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))',
          gap: 14,
          marginTop: 18,
        }}
      >
        <div
          style={{
            border: '1px solid var(--border)',
            borderRadius: 4,
            background: 'var(--bg-elevated)',
            padding: 14,
          }}
        >
          <div style={{ fontSize: 9, color: 'var(--ink-muted)', letterSpacing: '0.1em', marginBottom: 6 }}>
            WHY THIS MATTERS
          </div>
          <p style={{ margin: 0, fontSize: 12, color: 'var(--ink-secondary)', lineHeight: 1.55 }}>
            {narrative.why_this_matters ?? 'This shift may affect the operating context around tracked entities.'}
          </p>
        </div>
        <div
          style={{
            border: '1px solid var(--border)',
            borderRadius: 4,
            background: 'var(--bg-elevated)',
            padding: 14,
          }}
        >
          <div style={{ fontSize: 9, color: 'var(--ink-muted)', letterSpacing: '0.1em', marginBottom: 6 }}>
            WATCHPOINT
          </div>
          <p style={{ margin: 0, fontSize: 12, color: 'var(--ink-secondary)', lineHeight: 1.55 }}>
            {narrative.watchpoint ?? 'Monitor whether this shift continues across more sources.'}
          </p>
        </div>
      </div>

      <div
        style={{
          marginTop: 18,
          paddingTop: 16,
          borderTop: '1px solid var(--border)',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'flex-start',
            justifyContent: 'space-between',
            gap: 12,
            marginBottom: 12,
          }}
        >
          <details open style={{ flex: 1, minWidth: 0 }}>
            <summary
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                padding: '4px 8px',
                border: '1px solid var(--border)',
                borderRadius: 3,
                background: 'var(--bg-elevated)',
                color: 'var(--ink-secondary)',
                fontSize: 9,
                letterSpacing: '0.1em',
                textTransform: 'uppercase',
                cursor: 'pointer',
                listStyle: 'none',
              }}
            >
              View Evidence
              <span style={{ color: 'var(--ink-muted)' }}>
                {evidence.length}
              </span>
            </summary>

            <div style={{ marginTop: 12 }}>
              {evidence.length > 0 ? (
                <div style={{ display: 'grid', gap: 10 }}>
                  {evidence.slice(0, 5).map((article) => (
                    <a
                      key={article.id}
                      href={article.url ?? undefined}
                      target={article.url ? '_blank' : undefined}
                      rel={article.url ? 'noreferrer' : undefined}
                      style={{
                        display: 'grid',
                        gridTemplateColumns: 'minmax(0, 1fr) auto',
                        gap: 12,
                        alignItems: 'center',
                        padding: '12px 14px',
                        border: '1px solid var(--border)',
                        borderRadius: 4,
                        background: 'var(--bg-elevated)',
                        textDecoration: 'none',
                      }}
                    >
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontSize: 12, color: 'var(--ink)', lineHeight: 1.45 }}>
                          {article.title}
                        </div>
                        <div style={{ fontSize: 10, color: 'var(--ink-muted)', marginTop: 6 }}>
                          {article.source_name} / {formatDate(article.published_at ?? article.created_at)}
                          {article.platform ? ` / ${article.platform}` : ''}
                          {article.matched_entity ? ` / ${article.matched_entity}` : ''}
                        </div>
                      </div>
                      {article.url && (
                        <span
                          style={{
                            fontSize: 10,
                            color: 'var(--accent)',
                            letterSpacing: '0.06em',
                            textTransform: 'uppercase',
                          }}
                        >
                          Open
                        </span>
                      )}
                    </a>
                  ))}
                </div>
              ) : (
                <div style={{ fontSize: 12, color: 'var(--ink-muted)' }}>No evidence articles linked yet.</div>
              )}
            </div>
          </details>
          <Link
            href={pulseHref(narrative)}
            style={{
              fontSize: 10,
              color: 'var(--accent)',
              letterSpacing: '0.06em',
              textTransform: 'uppercase',
              whiteSpace: 'nowrap',
            }}
          >
            Ask PULSE about this
          </Link>
        </div>
      </div>
    </article>
  );
}

function NarrativeSection({
  title,
  helper,
  items,
  emptyTitle,
  emptyBody,
}: {
  title: string;
  helper: string;
  items: NarrativeDisplay[];
  emptyTitle: string;
  emptyBody: string;
}) {
  const countNoun =
    title === 'Watchlist Narratives' ? 'watchlist narrative' : 'wider environment narrative';
  const countLabel = `${items.length} ${countNoun}${items.length === 1 ? '' : 's'}`;

  return (
    <section style={{ display: 'grid', gap: 14 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 16, alignItems: 'baseline' }}>
        <div>
          <div style={{ fontSize: 10, color: 'var(--ink-muted)', letterSpacing: '0.1em', marginBottom: 5 }}>
            {title.toUpperCase()}
          </div>
          <p style={{ margin: 0, fontSize: 12, color: 'var(--ink-secondary)' }}>{helper}</p>
        </div>
        <div
          style={{
            fontFamily: 'var(--font-ibm-plex-mono)',
            fontSize: 11,
            color: 'var(--ink-muted)',
            whiteSpace: 'nowrap',
            letterSpacing: '0.04em',
          }}
        >
          {countLabel}
        </div>
      </div>

      {items.length > 0 ? (
        <div style={{ display: 'grid', gap: 12 }}>
          {items.map((narrative) => (
            <NarrativeCard key={narrative.id} narrative={narrative} />
          ))}
        </div>
      ) : (
        <div
          style={{
            border: '1px solid var(--border)',
            borderRadius: 6,
            background: 'var(--bg-surface)',
            padding: 16,
          }}
        >
          <div style={{ fontSize: 13, color: 'var(--ink)', marginBottom: 6 }}>{emptyTitle}</div>
          <div style={{ fontSize: 12, color: 'var(--ink-muted)' }}>{emptyBody}</div>
        </div>
      )}
    </section>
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
    const timer = window.setTimeout(loadData, 0);
    return () => window.clearTimeout(timer);
  }, []);

  const narrativeData = useMemo(() => {
    const negative = narratives.filter((n) => isNegative(n.shift_type)).length;
    const highMagnitude = narratives.filter((n) => Math.abs(n.magnitude || 0) >= 1.5).length;
    return {
      active_shifts: narratives.length,
      watchlist_shifts: watchlistNarratives.length,
      negative,
      high_magnitude: highMagnitude,
    };
  }, [narratives, watchlistNarratives]);

  const filteredWatchlist = useMemo(
    () => filterNarratives(watchlistNarratives, filter),
    [watchlistNarratives, filter]
  );
  const filteredWider = useMemo(
    () => filterNarratives(widerEnvironment, filter),
    [widerEnvironment, filter]
  );

  return (
    <div
      style={{
        height: 'calc(100vh - 64px)',
        overflowY: 'auto',
        overflowX: 'hidden',
        paddingRight: 16,
      }}
      className="panel-scroll"
    >
      <div style={{ padding: '24px 32px 88px', display: 'grid', gap: 20, maxWidth: 1180 }}>
        <div style={{ display: 'grid', gap: 14 }}>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 12, flexWrap: 'wrap' }}>
            <h1
              style={{
                fontFamily: 'var(--font-playfair-display)',
                fontSize: 28,
                fontWeight: 700,
                color: 'var(--ink)',
                margin: 0,
              }}
            >
              Narratives
            </h1>
            <span
              style={{
                fontSize: 11,
                color: 'var(--ink-muted)',
                letterSpacing: '0.1em',
                textTransform: 'uppercase',
              }}
            >
              Movement around tracked entities
            </span>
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
                    background: active ? 'var(--accent)' : 'var(--bg-elevated)',
                    color: active ? '#fff' : 'var(--ink-muted)',
                    border: '1px solid',
                    borderColor: active ? 'var(--accent)' : 'var(--border)',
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

          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))',
              gap: 1,
              border: '1px solid var(--border)',
              borderRadius: 6,
              overflow: 'hidden',
              maxWidth: 760,
            }}
          >
            {[
              { label: 'WATCHLIST', value: narrativeData.watchlist_shifts },
              { label: 'ACTIVE', value: narrativeData.active_shifts },
              { label: 'NEGATIVE', value: narrativeData.negative },
              { label: 'HIGH MAG', value: narrativeData.high_magnitude },
            ].map((stat) => (
              <div
                key={stat.label}
                style={{
                  padding: '10px 14px',
                  background: 'var(--bg-surface)',
                  minHeight: 58,
                }}
              >
                <div style={{ fontSize: 9, color: 'var(--ink-muted)', letterSpacing: '0.1em', marginBottom: 6 }}>
                  {stat.label}
                </div>
                <div
                  style={{
                    fontFamily: 'var(--font-ibm-plex-mono)',
                    fontSize: 22,
                    fontWeight: 700,
                    color: 'var(--ink)',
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
          <button onClick={loadData} className="text-sm text-[var(--accent)] hover:underline justify-self-start">
            Failed to load - click to retry
          </button>
        ) : loading ? (
          <div className="space-y-3">
            {[1, 2, 3].map((i) => (
              <div key={i} className="skeleton-line w-2/3" />
            ))}
          </div>
        ) : (
          <div style={{ display: 'grid', gap: 34 }}>
            <NarrativeSection
              title="Watchlist Narratives"
              helper="Narratives driven by or affecting your tracked entities."
              items={filteredWatchlist}
              emptyTitle="No watchlist narratives detected yet."
              emptyBody="Add entities on the Entities page to monitor narrative movement."
            />

            <NarrativeSection
              title="Wider Environment"
              helper="Other active narrative movement across the OpenPulse environment."
              items={filteredWider}
              emptyTitle="No wider environment narratives detected."
              emptyBody="Wider movement will appear here when the pipeline detects active shifts outside your watchlist."
            />
          </div>
        )}
      </div>
    </div>
  );
}
