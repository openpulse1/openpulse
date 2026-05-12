'use client';

import Link from 'next/link';
import { useEffect, useMemo, useState } from 'react';

type SignalType = 'alert' | 'narrative' | 'emerging' | 'evidence' | 'youtube' | 'watchlist';
type Severity = 'low' | 'medium' | 'high' | 'critical';
type FilterKey = 'all' | SignalType;

interface SignalItem {
  id: string;
  type: SignalType;
  title: string;
  summary: string;
  entity_name?: string;
  topic?: string;
  source_name?: string;
  created_at?: string | null;
  detected_at?: string | null;
  severity: Severity;
  status?: string;
  evidence_url?: string | null;
  articleId?: string;
  prompt: string;
}

const FILTERS: Array<{ key: FilterKey; label: string }> = [
  { key: 'all', label: 'All' },
  { key: 'watchlist', label: 'Watchlist' },
  { key: 'narrative', label: 'Narrative' },
  { key: 'emerging', label: 'Emerging' },
  { key: 'evidence', label: 'Evidence' },
  { key: 'youtube', label: 'YouTube' },
  { key: 'alert', label: 'Alerts' },
];

function timeAgo(dateStr: string | null | undefined): string {
  if (!dateStr) return 'time unknown';
  const diff = Date.now() - new Date(dateStr).getTime();
  const mins = Math.max(0, Math.floor(diff / 60_000));
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

function severityColor(severity: Severity): string {
  if (severity === 'critical') return 'var(--accent)';
  if (severity === 'high') return 'var(--negative)';
  if (severity === 'medium') return 'var(--warning)';
  return 'var(--ink-muted)';
}

function agentPromptHref(signal: SignalItem): string {
  const params = new URLSearchParams({ prompt: signal.prompt });
  if (signal.articleId) params.set('articleId', signal.articleId);
  return `/dashboard/agent?${params.toString()}`;
}

function signalTimestamp(signal: SignalItem): string | null | undefined {
  return signal.created_at ?? signal.detected_at;
}

export default function SignalInboxPage() {
  const [signals, setSignals] = useState<SignalItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [activeFilter, setActiveFilter] = useState<FilterKey>('all');

  useEffect(() => {
    let cancelled = false;

    async function loadSignals() {
      setLoading(true);
      setError(false);

      try {
        const res = await fetch('/api/dashboard/signals');
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (!cancelled) setSignals(Array.isArray(data.signals) ? data.signals : []);
      } catch {
        if (!cancelled) setError(true);
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    loadSignals();
    return () => {
      cancelled = true;
    };
  }, []);

  const filteredSignals = useMemo(() => {
    if (activeFilter === 'all') return signals;
    return signals.filter((signal) => signal.type === activeFilter);
  }, [activeFilter, signals]);

  const counts = useMemo(() => {
    return signals.reduce<Record<string, number>>((acc, signal) => {
      acc[signal.type] = (acc[signal.type] ?? 0) + 1;
      return acc;
    }, {});
  }, [signals]);

  return (
    <div className="-mx-8 -mt-6 h-[calc(100vh-72px)] overflow-hidden">
      <style>{`
        .signal-inbox-card {
          transition: border-color 140ms ease, background 140ms ease, transform 140ms ease, filter 140ms ease;
        }
        .signal-inbox-card:hover {
          border-color: var(--border-strong);
          background: var(--bg-elevated);
          transform: translateY(-1px);
          filter: brightness(1.02);
        }
        .signal-inbox-action {
          transition: color 140ms ease, opacity 140ms ease;
        }
        .signal-inbox-action::after {
          content: " ->";
          color: var(--ink-muted);
          transition: color 140ms ease;
        }
        .signal-inbox-action:hover,
        .signal-inbox-action:hover::after {
          color: var(--accent);
        }
      `}</style>

      <div className="panel-scroll h-full overflow-y-auto overflow-x-hidden bg-[var(--background)] px-8 py-6 pb-24">
        <div className="mx-auto grid max-w-6xl gap-5">
          <section className="border border-[var(--border)] bg-[var(--bg-surface)] p-5">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div>
                <h1 className="font-display text-2xl font-semibold text-[var(--ink)]">Signal Inbox</h1>
                <p className="mt-1 max-w-2xl text-sm text-[var(--ink-muted)]">
                  Watchlist alerts, narrative shifts, emerging signals, and high-priority evidence requiring attention.
                </p>
              </div>
              <div className="label-caps">{signals.length} open signals</div>
            </div>
          </section>

          <div className="flex flex-wrap gap-2">
            {FILTERS.map((filter) => {
              const count = filter.key === 'all' ? signals.length : counts[filter.key] ?? 0;
              const active = activeFilter === filter.key;
              return (
                <button
                  key={filter.key}
                  type="button"
                  onClick={() => setActiveFilter(filter.key)}
                  className={`border px-3 py-2 text-[0.625rem] uppercase tracking-[0.12em] transition-colors ${
                    active
                      ? 'border-[var(--accent)] text-[var(--accent)]'
                      : 'border-[var(--border)] text-[var(--ink-muted)] hover:border-[var(--border-strong)] hover:text-[var(--ink)]'
                  }`}
                >
                  {filter.label} {count > 0 ? count : ''}
                </button>
              );
            })}
          </div>

          {loading ? (
            <div className="border border-[var(--border)] bg-[var(--bg-surface)] p-5 text-sm text-[var(--ink-muted)]">
              Loading signal inbox...
            </div>
          ) : error ? (
            <div className="border border-[var(--border)] bg-[var(--bg-surface)] p-5 text-sm text-[var(--ink-muted)]">
              Unable to load Signal Inbox.
            </div>
          ) : filteredSignals.length === 0 ? (
            <div className="border border-[var(--border)] bg-[var(--bg-surface)] p-5">
              <p className="text-sm text-[var(--ink)]">No high-priority signals right now.</p>
              <p className="mt-1 text-sm text-[var(--ink-muted)]">
                When watchlist alerts, narrative shifts, emerging signals, or high-signal evidence appear, they will collect here.
              </p>
            </div>
          ) : (
            <section className="grid gap-3">
              {filteredSignals.map((signal) => (
                <article
                  key={signal.id}
                  className="signal-inbox-card border border-[var(--border)] bg-[var(--bg-surface)] p-4"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="label-caps text-[0.5625rem]">{signal.type}</span>
                    <span className="label-caps text-[0.5625rem]" style={{ color: severityColor(signal.severity) }}>
                      {signal.severity}
                    </span>
                    {signal.entity_name && (
                      <span className="label-caps text-[0.5625rem]">{signal.entity_name}</span>
                    )}
                    {signal.topic && (
                      <span className="label-caps text-[0.5625rem]">{signal.topic}</span>
                    )}
                    {signal.source_name && (
                      <span className="label-caps text-[0.5625rem]">{signal.source_name}</span>
                    )}
                    <span className="label-caps text-[0.5625rem]">{timeAgo(signalTimestamp(signal))}</span>
                  </div>

                  <div className="mt-3 grid gap-3 md:grid-cols-[minmax(0,1fr)_auto]">
                    <div className="min-w-0">
                      <h2 className="font-display text-base font-medium leading-snug text-[var(--ink)]">
                        {signal.title}
                      </h2>
                      <p className="mt-1 text-sm leading-relaxed text-[var(--ink-secondary)]">
                        {signal.summary}
                      </p>
                    </div>

                    <div className="flex shrink-0 items-center gap-3 self-start">
                      <Link
                        href={agentPromptHref(signal)}
                        className="signal-inbox-action text-[0.625rem] uppercase tracking-[0.12em] text-[var(--accent)]"
                      >
                        Ask PULSE
                      </Link>
                      {signal.evidence_url && (
                        <a
                          href={signal.evidence_url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="signal-inbox-action text-[0.625rem] uppercase tracking-[0.12em] text-[var(--ink-muted)]"
                        >
                          Open Evidence
                        </a>
                      )}
                    </div>
                  </div>
                </article>
              ))}
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
