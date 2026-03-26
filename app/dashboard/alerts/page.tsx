'use client';

import { useEffect, useState } from 'react';
import { Toggle } from '@/components/ui/Toggle';
import { SentimentBadge } from '@/components/dashboard/SentimentBadge';
import { SkeletonCard } from '@/components/dashboard/SkeletonCard';
import { Search, X } from 'lucide-react';

interface AlertRule {
  id: string;
  alert_name: string;
  entity_name: string;
  condition_type: string;
  threshold_value: number;
  last_triggered_at: string | null;
  is_active: boolean;
  severity: string;
}

interface WatchlistEntity {
  entity_id: string;
  entity_name: string;
  weighted_score: number;
  type?: string;
  trend: 'rising' | 'falling' | 'stable';
}

function timeAgo(dateStr: string | null): string {
  if (!dateStr) return 'Never';
  const ms = Date.now() - new Date(dateStr).getTime();
  const mins = Math.floor(ms / 60000);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

function statusBadge(trend: string): { text: string; color: string } {
  if (trend === 'falling') return { text: 'VOLATILE', color: 'text-[var(--warning)] bg-[var(--warning-bg)]' };
  if (trend === 'rising') return { text: 'POSITIVE', color: 'text-[var(--positive)] bg-[var(--positive-bg)]' };
  return { text: 'STABLE', color: 'text-[var(--accent)] bg-[var(--accent-glow)]' };
}

export default function AlertsPage() {
  const [rules, setRules] = useState<AlertRule[]>([]);
  const [watchlist, setWatchlist] = useState<WatchlistEntity[]>([]);
  const [loading, setLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState('');

  useEffect(() => {
    Promise.all([
      fetch('/api/dashboard/alerts').then((r) => r.ok ? r.json() : null),
      fetch('/api/dashboard/watchlist').then((r) => r.ok ? r.json() : null),
    ])
      .then(([alertData, watchData]) => {
        if (alertData?.rules) setRules(alertData.rules);
        if (watchData?.watchlist) setWatchlist(watchData.watchlist);
      })
      .catch(() => {})
      .finally(() => setLoading(false));
  }, []);

  const toggleAlert = async (id: string, active: boolean) => {
    setRules((prev) => prev.map((r) => r.id === id ? { ...r, is_active: active } : r));
    try {
      await fetch(`/api/dashboard/alerts/${id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ is_active: active }),
      });
    } catch {
      setRules((prev) => prev.map((r) => r.id === id ? { ...r, is_active: !active } : r));
    }
  };

  const entityLimit = 20;

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-start justify-between">
        <div>
          <h1 className="font-display text-xl font-extrabold text-[var(--text-primary)] tracking-tight">
            Intelligence Control
          </h1>
          <p className="text-xs text-[var(--text-secondary)] mt-0.5">
            MONITORING PARAMETERS & ASSET WATCHLISTS
          </p>
        </div>
        <div className="bg-[var(--bg-card)] border border-[var(--border)] rounded-lg p-3 max-w-xs">
          <h3 className="text-[10px] font-display tracking-widest text-[var(--text-muted)] uppercase mb-1">
            Global Status Report
          </h3>
          <p className="text-xs text-[var(--text-secondary)]">
            {rules.filter((r) => r.is_active).length} active rules monitoring {watchlist.length} entities.
          </p>
        </div>
      </div>

      {/* Active Alert Rules */}
      <div className="bg-[var(--bg-card)] border border-[var(--border)] rounded-lg p-4">
        <h2 className="font-display text-xs font-semibold tracking-widest text-[var(--text-secondary)] uppercase mb-3">
          Active Alert Rules
        </h2>
        {loading ? (
          <SkeletonCard lines={6} />
        ) : rules.length === 0 ? (
          <p className="text-sm text-[var(--text-muted)] py-4">No alert rules configured</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-[10px] font-display tracking-widest text-[var(--text-muted)] uppercase">
                  <th className="text-left py-2">Rule Name</th>
                  <th className="text-left py-2">Condition</th>
                  <th className="text-left py-2">Threshold</th>
                  <th className="text-left py-2">Last Triggered</th>
                  <th className="text-right py-2">Status</th>
                </tr>
              </thead>
              <tbody>
                {rules.map((rule) => (
                  <tr key={rule.id} className="border-t border-[var(--border)]">
                    <td className="py-2.5 text-[var(--text-primary)] font-medium">{rule.alert_name}</td>
                    <td className="py-2.5">
                      <span className="text-xs px-2 py-0.5 rounded-full bg-[var(--bg-elevated)] text-[var(--text-secondary)]">
                        {rule.condition_type.replace(/_/g, ' ')}
                      </span>
                    </td>
                    <td className="py-2.5">
                      <SentimentBadge score={rule.threshold_value} size="sm" />
                    </td>
                    <td className="py-2.5 text-[var(--text-muted)]" style={{ fontFamily: 'var(--font-jetbrains-mono)' }}>
                      {timeAgo(rule.last_triggered_at)}
                    </td>
                    <td className="py-2.5 text-right">
                      <Toggle checked={rule.is_active} onChange={(v) => toggleAlert(rule.id, v)} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Entity Watchlist */}
      <div className="bg-[var(--bg-card)] border border-[var(--border)] rounded-lg p-4">
        <div className="flex items-center justify-between mb-3">
          <h2 className="font-display text-xs font-semibold tracking-widest text-[var(--text-secondary)] uppercase">
            Entity Watchlist
          </h2>
          <div className="flex items-center gap-2">
            <span className="text-[10px] text-[var(--text-muted)]" style={{ fontFamily: 'var(--font-jetbrains-mono)' }}>
              {watchlist.length}/{entityLimit} ENTITIES USED
            </span>
          </div>
        </div>

        {/* Usage bar */}
        <div className="w-full h-1.5 bg-[var(--bg-elevated)] rounded-full mb-4">
          <div
            className="h-full bg-[var(--accent)] rounded-full transition-all duration-300"
            style={{ width: `${(watchlist.length / entityLimit) * 100}%` }}
          />
        </div>

        {/* Search */}
        <div className="flex items-center bg-[var(--bg-elevated)] rounded-lg px-3 mb-4">
          <Search size={14} className="text-[var(--text-muted)]" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="+ Add entity to watchlist..."
            className="flex-1 bg-transparent py-2 px-2 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none"
          />
          <span className="text-[10px] text-[var(--text-muted)]">Cmd+K</span>
        </div>

        {/* Entity Cards */}
        {loading ? (
          <div className="grid grid-cols-3 gap-3 max-[900px]:grid-cols-2 max-[600px]:grid-cols-1">
            {Array.from({ length: 6 }).map((_, i) => <SkeletonCard key={i} lines={3} />)}
          </div>
        ) : (
          <div className="grid grid-cols-3 gap-3 max-[900px]:grid-cols-2 max-[600px]:grid-cols-1">
            {watchlist
              .filter((e) => !searchQuery || e.entity_name.toLowerCase().includes(searchQuery.toLowerCase()))
              .map((entity, i) => {
                const abbr = entity.entity_name.slice(0, 2).toUpperCase();
                const badge = statusBadge(entity.trend);
                return (
                  <div
                    key={entity.entity_id}
                    className="group relative rounded-lg p-3 bg-[var(--bg-surface)] border border-[var(--border)] hover:border-[var(--border-bright)] transition-all animate-fade-up"
                    style={{ animationDelay: `${i * 50}ms` }}
                  >
                    <button className="absolute top-2 right-2 opacity-0 group-hover:opacity-100 transition-opacity text-[var(--text-muted)] hover:text-[var(--negative)]">
                      <X size={12} />
                    </button>
                    <div className="flex items-center gap-2 mb-2">
                      <span className="w-8 h-8 rounded-lg bg-[var(--accent-glow)] text-[var(--accent)] flex items-center justify-center text-xs font-display font-bold">
                        {abbr}
                      </span>
                      <div>
                        <p className="text-sm font-semibold text-[var(--text-primary)]">{entity.entity_name}</p>
                      </div>
                    </div>
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className={`text-[9px] font-display tracking-widest uppercase px-1.5 py-0.5 rounded-full ${badge.color}`}>
                        {badge.text}
                      </span>
                      <span className="text-[9px] font-display tracking-widest uppercase px-1.5 py-0.5 rounded-full bg-[var(--bg-elevated)] text-[var(--text-muted)]">
                        POLITICAL
                      </span>
                    </div>
                  </div>
                );
              })}
          </div>
        )}
      </div>
    </div>
  );
}
