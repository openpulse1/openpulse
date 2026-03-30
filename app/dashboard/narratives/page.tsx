'use client';

import { useEffect, useState } from 'react';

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

function shiftLabel(type: string): string {
  if (type.includes('positive')) return 'POSITIVE';
  if (type.includes('negative')) return 'NEGATIVE';
  if (type.includes('recovery')) return 'RECOVERY';
  if (type.includes('decline')) return 'DECLINE';
  return type.replace(/_/g, ' ').toUpperCase();
}

function cleanNarrativeLabel(label: string): string {
  const lower = label.toLowerCase();
  if (lower.includes('spike') && lower.includes('negative')) return 'Negative Sentiment Spike';
  if (lower.includes('spike') && lower.includes('positive')) return 'Positive Sentiment Surge';
  if (lower.includes('reversal') && lower.includes('positive')) return 'Positive Reversal';
  if (lower.includes('reversal') && lower.includes('negative')) return 'Negative Reversal';
  if (lower.includes('sustained') && lower.includes('decline')) return 'Sustained Decline';
  if (lower.includes('sustained') && lower.includes('recovery')) return 'Sustained Recovery';
  return label
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .slice(0, 60);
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

export default function NarrativesPage() {
  const [narratives, setNarratives] = useState<NarrativeShift[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);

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
      <p className="text-sm text-[var(--ink-muted)] mb-8">Active narrative shifts detected across monitored entities</p>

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
      ) : (
        <div>
          <div className="flex items-center border-b border-[var(--border-strong)] pb-2">
            <span className="label-caps flex-1">NARRATIVE</span>
            <span className="label-caps w-36">ENTITY</span>
            <span className="label-caps w-28 text-right">TYPE</span>
            <span className="label-caps w-20 text-right">MAGNITUDE</span>
            <span className="label-caps w-20 text-right">SOURCES</span>
            <span className="label-caps w-24 text-right">DETECTED</span>
          </div>
          {narratives.map((n) => (
            <div key={n.id} className="flex items-center py-3 border-b border-[var(--border)]">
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
              <span className="font-mono text-sm text-[var(--ink-secondary)] w-20 text-right">
                {n.magnitude > 0 ? '+' : ''}{n.magnitude.toFixed(1)}&sigma;
              </span>
              <span className="font-mono text-sm text-[var(--ink-secondary)] w-20 text-right">
                {n.source_count}
              </span>
              <span className="text-sm text-[var(--ink-muted)] w-24 text-right">
                {timeAgo(n.detected_at)}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
