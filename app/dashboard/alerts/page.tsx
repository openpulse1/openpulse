'use client';

import { useEffect, useState, useRef, useCallback } from 'react';
import { Toggle } from '@/components/ui/Toggle';

interface AlertRule {
  id: string;
  alert_name: string;
  entity_id: string;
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
  entity_type?: string;
  current_score: number | null;
  trend: 'rising' | 'falling' | 'stable';
}

interface SearchEntity {
  id: string;
  name: string;
  entity_type: string;
}

function statusLabel(trend: string): string {
  if (trend === 'rising') return 'POSITIVE';
  if (trend === 'falling') return 'VOLATILE';
  return 'STABLE';
}

function statusColor(trend: string): string {
  if (trend === 'rising') return 'var(--positive)';
  if (trend === 'falling') return 'var(--negative)';
  return 'var(--ink-muted)';
}

export default function AlertsPage() {
  const [rules, setRules] = useState<AlertRule[]>([]);
  const [watchlist, setWatchlist] = useState<WatchlistEntity[]>([]);
  const [entityLimit, setEntityLimit] = useState(20);
  const [loading, setLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<SearchEntity[]>([]);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState(false);
  const [addingId, setAddingId] = useState<string | null>(null);
  const [addedId, setAddedId] = useState<string | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const loadData = () => {
    setLoading(true);
    setError(false);
    Promise.all([
      fetch('/api/dashboard/alerts').then((r) => r.json()),
      fetch('/api/dashboard/watchlist').then((r) => r.json()),
    ]).then(([alertData, wlData]) => {
      setRules(alertData.rules ?? []);
      setWatchlist(wlData.watchlist ?? []);
      setLoading(false);
    }).catch(() => {
      setError(true);
      setLoading(false);
    });
  };

  useEffect(() => { loadData(); }, []);

  const toggleAlert = async (alertId: string, isActive: boolean) => {
    setRules((prev) =>
      prev.map((r) => (r.id === alertId ? { ...r, is_active: isActive } : r))
    );

    await fetch(`/api/dashboard/alerts/${alertId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ is_active: isActive }),
    });
  };

  const doSearch = useCallback(async (query: string) => {
    if (query.length < 2) {
      setSearchResults([]);
      setSearching(false);
      return;
    }
    setSearching(true);
    try {
      const res = await fetch(`/api/entities/search?q=${encodeURIComponent(query)}`);
      const data = await res.json();
      setSearchResults(data.entities ?? []);
    } catch {
      setSearchResults([]);
    }
    setSearching(false);
  }, []);

  const searchEntities = (query: string) => {
    setSearchQuery(query);
    if (debounceRef.current) clearTimeout(debounceRef.current);
    if (query.length < 2) {
      setSearchResults([]);
      return;
    }
    debounceRef.current = setTimeout(() => doSearch(query), 300);
  };

  const addEntity = async (entityId: string) => {
    setAddingId(entityId);
    const res = await fetch('/api/dashboard/watchlist/manage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ entity_id: entityId }),
    });

    if (res.ok) {
      setAddedId(entityId);
      setTimeout(() => setAddedId(null), 1000);
      setSearchQuery('');
      setSearchResults([]);
      const wlRes = await fetch('/api/dashboard/watchlist');
      const wlData = await wlRes.json();
      setWatchlist(wlData.watchlist ?? []);
    }
    setAddingId(null);
  };

  const removeEntity = async (entityId: string) => {
    setRemovingId(entityId);
    await fetch('/api/dashboard/watchlist/manage', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ entity_id: entityId }),
    });

    setWatchlist((prev) => prev.filter((e) => e.entity_id !== entityId));
    setRemovingId(null);
  };

  if (error) {
    return (
      <div className="pt-6">
        <button onClick={loadData} className="text-sm text-[var(--accent)] hover:underline">
          Failed to load — click to retry
        </button>
      </div>
    );
  }

  if (loading) {
    return (
      <div className="space-y-3 pt-6">
        {[1, 2, 3].map((i) => <div key={i} className="skeleton-line w-2/3" />)}
      </div>
    );
  }

  const watchlistIds = new Set(watchlist.map((e) => e.entity_id));

  return (
    <div>
      <h1 className="font-display text-2xl font-semibold text-[var(--ink)] mb-1">Alerts & Watchlist</h1>
      <p className="text-sm text-[var(--ink-muted)] mb-8">Manage alert rules and tracked entities</p>

      <h2 className="label-caps mb-4">ACTIVE ALERT RULES</h2>
      {rules.length === 0 ? (
        <p className="text-sm text-[var(--ink-muted)] mb-8">No alert rules configured</p>
      ) : (
        <div className="mb-10">
          <div className="flex items-center border-b border-[var(--border-strong)] pb-2">
            <span className="label-caps flex-1">ENTITY</span>
            <span className="label-caps w-40">CONDITION</span>
            <span className="label-caps w-24 text-right">THRESHOLD</span>
            <span className="label-caps w-32 text-right">LAST TRIGGERED</span>
            <span className="label-caps w-16 text-right">STATUS</span>
          </div>
          {rules.map((rule) => (
            <div key={rule.id} className="flex items-center py-3 border-b border-[var(--border)]">
              <span className="text-sm font-medium text-[var(--ink)] flex-1">{rule.entity_name}</span>
              <span className="text-sm text-[var(--ink-secondary)] w-40">
                {rule.condition_type.replace(/_/g, ' ')}
              </span>
              <span className="font-mono text-sm text-[var(--ink-secondary)] w-24 text-right">
                {rule.threshold_value}
              </span>
              <span className="text-sm text-[var(--ink-muted)] w-32 text-right">
                {rule.last_triggered_at
                  ? new Date(rule.last_triggered_at).toLocaleDateString('en-ZA')
                  : '—'}
              </span>
              <div className="w-16 flex justify-end">
                <Toggle
                  checked={rule.is_active}
                  onChange={(checked) => toggleAlert(rule.id, checked)}
                />
              </div>
            </div>
          ))}
        </div>
      )}

      <hr className="border-[var(--border)] mb-8" />

      <h2 className="label-caps mb-1">ENTITY WATCHLIST</h2>
      <p className="text-sm text-[var(--ink-muted)] mb-4">
        {watchlist.length} OF {entityLimit} ENTITIES
      </p>

      <div className="relative mb-6 max-w-md">
        <input
          type="text"
          value={searchQuery}
          onChange={(e) => searchEntities(e.target.value)}
          placeholder="Search entities to add..."
          className="w-full bg-transparent border border-[var(--border-strong)] px-4 py-2 text-sm text-[var(--ink)] placeholder:text-[var(--ink-muted)] focus:outline-none focus:border-[var(--accent)]"
        />
        {searchResults.length > 0 && (
          <div className="absolute top-full left-0 right-0 bg-[var(--bg-surface)] border border-[var(--border)] shadow-md z-10 mt-1">
            {searchResults.map((entity) => {
              const alreadyWatched = watchlistIds.has(entity.id);
              return (
                <button
                  key={entity.id}
                  onClick={() => !alreadyWatched && addEntity(entity.id)}
                  disabled={alreadyWatched || addingId === entity.id}
                  className="w-full text-left px-4 py-2 text-sm hover:bg-[var(--bg-elevated)] transition-colors flex items-center justify-between disabled:opacity-60"
                >
                  <span className="text-[var(--ink)]">
                    {entity.name}
                    <span className="label-caps text-[0.5625rem] ml-2">{entity.entity_type?.replace(/_/g, ' ') ?? ''}</span>
                  </span>
                  {alreadyWatched ? (
                    <span className="label-caps text-[0.5625rem] text-[var(--positive)]">MONITORING</span>
                  ) : addingId === entity.id ? (
                    <span className="label-caps text-[0.5625rem]">ADDING...</span>
                  ) : (
                    <span className="label-caps text-[0.5625rem]">ADD TO WATCHLIST</span>
                  )}
                </button>
              );
            })}
          </div>
        )}
        {searching && <span className="absolute right-3 top-2.5 text-xs text-[var(--ink-muted)]">...</span>}
      </div>

      <div>
        {watchlist.length === 0 ? (
          <p className="text-sm text-[var(--ink-muted)] py-4">No entities monitored yet. Search above to add entities.</p>
        ) : (
          watchlist.map((entity) => (
            <div key={entity.entity_id} className="flex items-center py-2.5 border-b border-[var(--border)] group">
              <span className="text-sm font-medium text-[var(--ink)] flex-1">{entity.entity_name}</span>
              <span
                className="label-caps text-[0.625rem] mr-4"
                style={{ color: statusColor(entity.trend) }}
              >
                {statusLabel(entity.trend)}
              </span>
              <button
                onClick={() => removeEntity(entity.entity_id)}
                disabled={removingId === entity.entity_id}
                className="text-[var(--ink-muted)] hover:text-[var(--accent)] transition-colors text-sm disabled:opacity-40 opacity-0 group-hover:opacity-100"
                title="Remove from watchlist"
              >
                ×
              </button>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
