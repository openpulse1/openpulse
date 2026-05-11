'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useSearchParams, useRouter } from 'next/navigation';
import {
  LineChart,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
  ReferenceLine,
} from 'recharts';
import { cleanNarrativeLabel } from '@/lib/utils/narratives';

interface WatchlistEntity {
  entity_id: string;
  entity_name: string;
  entity_type?: string;
  current_score: number | null;
  trend: 'rising' | 'falling' | 'stable';
  last_updated: string | null;
}

interface SearchEntity {
  id: string;
  name: string;
  type: string;
  slug?: string;
  aliases?: string[];
  description?: string | null;
}

interface SignalEvidence {
  id: string;
  title: string;
  source_name: string;
  platform: string | null;
  published_at: string | null;
  created_at: string | null;
  url: string | null;
}

interface SuggestedEntity {
  entity_id: string;
  name: string;
  type: string;
  slug?: string | null;
  description?: string | null;
  aliases?: string[];
  mention_count: number;
  source_count: number;
  latest_seen_at: string | null;
  sentiment_summary?: string | null;
  related_topics?: string[];
  reason: string;
  evidence: SignalEvidence[];
  already_tracked: false;
}

interface SuggestedTopic {
  topic: string;
  label: string;
  article_count: number;
  source_count: number;
  latest_seen_at: string | null;
  related_entities: string[];
  reason: string;
  evidence: SignalEvidence[];
}

interface SentimentPoint {
  date: string;
  score: number;
}

interface Narrative {
  id: string;
  label: string;
  type: string;
  magnitude: number;
  detected_at: string;
  source_count: number;
}

interface TopArticle {
  id: string;
  title: string;
  source: string;
  published_at: string;
  sentiment: number;
  url: string | null;
}

interface EntityDetail {
  entity: { id: string; name: string; type: string };
  sentiment_history: SentimentPoint[];
  narratives: Narrative[];
  top_articles: TopArticle[];
  current_score: number;
  trend: string;
}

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

interface AlertEvent {
  id: string;
  severity: string;
  entity_name: string;
  condition_type: string;
  description: string;
  triggered_at: string;
}

type TabKey = 'overview' | 'articles' | 'alerts';

function formatScore(score: number | null): string {
  if (score === null) return '—';
  const sign = score > 0 ? '+' : '';
  return `${sign}${score.toFixed(2)}`;
}

function scoreColor(score: number | null): string {
  if (score === null) return 'var(--ink-muted)';
  if (score > 0.1) return 'var(--positive)';
  if (score < -0.1) return 'var(--negative)';
  return 'var(--ink-secondary)';
}

function trendChar(trend: string): string {
  if (trend === 'rising') return '↑';
  if (trend === 'falling') return '↓';
  return '→';
}

function trendColor(trend: string): string {
  if (trend === 'rising') return 'var(--positive)';
  if (trend === 'falling') return 'var(--negative)';
  return 'var(--ink-muted)';
}

function narrativeTypeColor(type: string): string {
  if (type.includes('negative') || type.includes('decline')) return 'var(--negative)';
  if (type.includes('positive') || type.includes('recovery')) return 'var(--positive)';
  return 'var(--warning)';
}

function narrativeTypeBadge(type: string): string {
  if (type.includes('negative') || type.includes('decline')) return 'NEGATIVE';
  if (type.includes('positive') || type.includes('recovery')) return 'POSITIVE';
  return 'EMERGING';
}

function timeAgo(dateStr: string): string {
  const diff = Date.now() - new Date(dateStr).getTime();
  const hours = Math.floor(diff / (1000 * 60 * 60));
  if (hours < 1) return 'just now';
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days === 1) return '1 day ago';
  return `${days} days ago`;
}

function signalTimeAgo(dateStr: string | null): string {
  return dateStr ? timeAgo(dateStr) : 'time unknown';
}

function agentPromptHref(prompt: string): string {
  return `/dashboard/agent?prompt=${encodeURIComponent(prompt)}`;
}

export default function EntitiesPage() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const idParam = searchParams.get('id');

  const [selectedEntityId, setSelectedEntityId] = useState<string | null>(null);
  const [watchlist, setWatchlist] = useState<WatchlistEntity[]>([]);
  const [alertRules, setAlertRules] = useState<AlertRule[]>([]);
  const [alertEvents, setAlertEvents] = useState<AlertEvent[]>([]);
  const [entityLimit, setEntityLimit] = useState(20);
  const [detail, setDetail] = useState<EntityDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState(false);
  const [activeTab, setActiveTab] = useState<TabKey>('overview');
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<SearchEntity[]>([]);
  const [searching, setSearching] = useState(false);
  const [manageError, setManageError] = useState<string | null>(null);
  const [addingId, setAddingId] = useState<string | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [suggestedEntities, setSuggestedEntities] = useState<SuggestedEntity[]>([]);
  const [suggestedTopics, setSuggestedTopics] = useState<SuggestedTopic[]>([]);
  const [signalsLoading, setSignalsLoading] = useState(true);
  const [signalsError, setSignalsError] = useState<string | null>(null);

  useEffect(() => {
    if (idParam) setSelectedEntityId(idParam);
  }, [idParam]);

  const loadEmergingSignals = () => {
    setSignalsLoading(true);
    setSignalsError(null);
    fetch('/api/dashboard/emerging-signals')
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      })
      .then((data) => {
        setSuggestedEntities(Array.isArray(data.entities) ? data.entities : []);
        setSuggestedTopics(Array.isArray(data.topics) ? data.topics : []);
        setSignalsLoading(false);
      })
      .catch(() => {
        setSignalsError('Could not load emerging signals.');
        setSignalsLoading(false);
      });
  };

  const loadWatchlist = () => {
    setLoading(true);
    setError(false);
    Promise.all([
      fetch('/api/dashboard/watchlist').then((r) => r.json()),
      fetch('/api/dashboard/alerts').then((r) => r.ok ? r.json() : { rules: [], alerts: [] }).catch(() => ({ rules: [], alerts: [] })),
    ])
      .then(([wlData, alertsData]) => {
        setWatchlist(wlData.watchlist ?? []);
        setEntityLimit(wlData.entity_limit ?? 20);
        setAlertRules(alertsData.rules ?? []);
        setAlertEvents(alertsData.alerts ?? []);
        setLoading(false);
      })
      .catch(() => {
        setError(true);
        setLoading(false);
      });
  };

  useEffect(() => {
    loadWatchlist();
    loadEmergingSignals();
  }, []);

  useEffect(() => {
    if (!searchOpen || searchQuery.trim().length < 1) {
      setSearchResults([]);
      return;
    }

    const timer = setTimeout(async () => {
      setSearching(true);
      try {
        const res = await fetch(`/api/entities/search?q=${encodeURIComponent(searchQuery.trim())}`);
        if (!res.ok) throw new Error('Search failed');
        const data = await res.json();
        setSearchResults(Array.isArray(data) ? data : []);
      } catch {
        setSearchResults([]);
      } finally {
        setSearching(false);
      }
    }, 250);

    return () => clearTimeout(timer);
  }, [searchOpen, searchQuery]);

  useEffect(() => {
    if (!selectedEntityId) {
      setDetail(null);
      return;
    }
    setDetailLoading(true);
    setDetailError(false);
    fetch(`/api/dashboard/entity/${selectedEntityId}`)
      .then((r) => {
        if (!r.ok) throw new Error('Failed');
        return r.json();
      })
      .then((data) => {
        setDetail(data);
        setDetailLoading(false);
      })
      .catch(() => {
        setDetailError(true);
        setDetailLoading(false);
      });
  }, [selectedEntityId]);

  const watchlistIds = new Set(watchlist.map((entity) => entity.entity_id));
  const entityLimitReached = watchlist.length >= entityLimit;
  const visibleSuggestedEntities = suggestedEntities.filter((entity) => !watchlistIds.has(entity.entity_id));
  const hasEmergingSignals = visibleSuggestedEntities.length > 0 || suggestedTopics.length > 0;

  const addEntity = async (entity: SearchEntity) => {
    if (watchlistIds.has(entity.id)) return;
    if (entityLimitReached) {
      setManageError('Entity limit reached for your plan.');
      return;
    }

    setAddingId(entity.id);
    setManageError(null);

    try {
      const res = await fetch('/api/dashboard/watchlist/manage', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ entity_id: entity.id }),
      });

      if (!res.ok) {
        const body = await res.json().catch(() => null) as { error?: string } | null;
        if (body?.error === 'ENTITY_LIMIT_REACHED') {
          setManageError('Entity limit reached for your plan.');
        } else {
          setManageError('Could not add entity. Please try again.');
        }
        return;
      }

      setSearchQuery('');
      setSearchResults([]);
      loadWatchlist();
      loadEmergingSignals();
    } catch {
      setManageError('Could not add entity. Please try again.');
    } finally {
      setAddingId(null);
    }
  };

  const removeEntity = async (entityId: string) => {
    setRemovingId(entityId);
    setManageError(null);

    try {
      const res = await fetch('/api/dashboard/watchlist/manage', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ entity_id: entityId }),
      });

      if (!res.ok) {
        setManageError('Could not remove entity. Please try again.');
        return;
      }

      setWatchlist((prev) => prev.filter((entity) => entity.entity_id !== entityId));
      if (selectedEntityId === entityId) {
        setSelectedEntityId(null);
        router.push('/dashboard/entities');
      }
      loadWatchlist();
      loadEmergingSignals();
    } catch {
      setManageError('Could not remove entity. Please try again.');
    } finally {
      setRemovingId(null);
    }
  };

  const addSuggestedEntity = (entity: SuggestedEntity) => {
    addEntity({
      id: entity.entity_id,
      name: entity.name,
      type: entity.type,
      slug: entity.slug ?? undefined,
      aliases: entity.aliases,
      description: entity.description,
    });
  };

  if (error) {
    return (
      <div style={{ height: 'calc(100vh - 64px)', overflowY: 'auto' }} className="panel-scroll pr-4">
        <div className="pt-6">
          <button onClick={loadWatchlist} className="text-sm text-[var(--accent)] hover:underline">
            Failed to load — click to retry
          </button>
        </div>
      </div>
    );
  }

  if (loading) {
    return (
      <div style={{ height: 'calc(100vh - 64px)', overflowY: 'auto' }} className="panel-scroll pr-4">
        <div className="space-y-3 pt-6">
          {[1, 2, 3, 4].map((i) => <div key={i} className="skeleton-line w-1/2" />)}
        </div>
      </div>
    );
  }

  // STATE A — Entity list
  if (!selectedEntityId) {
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
      <div style={{ display: 'grid', gap: 20, paddingBottom: 88, maxWidth: 1180 }}>
        <div className="flex items-start justify-between gap-4">
          <div>
            <span className="label-caps text-[var(--accent)] mb-2 block">WATCHLIST CONTROL CENTRE</span>
            <h1 className="font-display text-2xl font-semibold text-[var(--ink)] mb-1">Entities</h1>
            <p className="text-sm text-[var(--ink-muted)]">
              Manage the entities your organisation is tracking across sentiment, narratives, alerts, and briefings.
            </p>
            <p className="label-caps mt-3">
              {watchlist.length} OF {entityLimit} ENTITIES TRACKED
            </p>
          </div>
          <button
            onClick={() => {
              setSearchOpen((open) => !open);
              setManageError(null);
            }}
            className="shrink-0 bg-[var(--accent)] text-white px-4 py-2 text-xs font-medium tracking-[0.1em] uppercase hover:bg-[var(--accent-dark)] transition-colors"
            style={{ borderRadius: '2px' }}
            title="Add entity to watchlist"
          >
            Add entity
          </button>
        </div>

        {searchOpen && (
          <div className="border border-[var(--border)] bg-[var(--bg-surface)] p-4 mb-6 max-w-2xl">
            <div className="relative">
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => {
                  setSearchQuery(e.target.value);
                  setManageError(null);
                }}
                placeholder="Search entities to add..."
                className="w-full bg-transparent border border-[var(--border-strong)] px-4 py-2.5 text-sm text-[var(--ink)] placeholder:text-[var(--ink-muted)] focus:outline-none focus:border-[var(--accent)]"
              />
              {searching && <span className="absolute right-3 top-3 text-xs text-[var(--ink-muted)]">...</span>}
            </div>

            {manageError && (
              <p className="text-sm text-[var(--accent)] mt-3">{manageError}</p>
            )}

            {entityLimitReached && (
              <p className="text-sm text-[var(--ink-muted)] mt-3">Entity limit reached for your plan.</p>
            )}

            {searchQuery.trim().length > 0 && !searching && searchResults.length === 0 && (
              <p className="text-sm text-[var(--ink-muted)] mt-4">No matching entities found.</p>
            )}

            {searchResults.length > 0 && (
              <div className="mt-3 border-t border-[var(--border)]">
                {searchResults.map((entity) => {
                  const alreadyTracked = watchlistIds.has(entity.id);
                  const disabled = alreadyTracked || entityLimitReached || addingId === entity.id;
                  const secondary = entity.description || (entity.aliases?.length ? entity.aliases.join(', ') : null);

                  return (
                    <div key={entity.id} className="flex items-start gap-3 py-3 border-b border-[var(--border)]">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="text-sm font-medium text-[var(--ink)]">{entity.name}</span>
                          <span className="label-caps text-[0.5625rem]">{entity.type.replace(/_/g, ' ')}</span>
                        </div>
                        {secondary && (
                          <p className="text-xs text-[var(--ink-muted)] mt-1 line-clamp-2">{secondary}</p>
                        )}
                      </div>
                      <button
                        onClick={() => addEntity(entity)}
                        disabled={disabled}
                        className="shrink-0 border border-[var(--border)] bg-[var(--bg-elevated)] px-3 py-1.5 text-[0.625rem] tracking-[0.12em] uppercase text-[var(--ink-secondary)] hover:border-[var(--accent)] hover:text-[var(--accent)] disabled:hover:border-[var(--border)] disabled:hover:text-[var(--ink-secondary)] disabled:opacity-50 transition-colors"
                        title={alreadyTracked ? `${entity.name} is already tracked` : `Add ${entity.name} to watchlist`}
                      >
                        {alreadyTracked ? 'Tracked' : addingId === entity.id ? 'Adding...' : 'Add'}
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        <section className="border border-[var(--border)] bg-[var(--bg-surface)] p-5">
          <div className="flex items-start justify-between gap-4 mb-4">
            <div>
              <h2 className="label-caps text-[var(--accent)] mb-1">SUGGESTED TO TRACK</h2>
              <p className="text-sm text-[var(--ink-muted)]">
                Untracked entities and topics gaining momentum in recent OpenPulse coverage.
              </p>
            </div>
            <button
              onClick={loadEmergingSignals}
              className="shrink-0 text-[0.625rem] tracking-[0.12em] uppercase text-[var(--ink-muted)] hover:text-[var(--accent)] transition-colors"
            >
              Refresh
            </button>
          </div>

          {signalsLoading ? (
            <div className="space-y-3">
              {[1, 2].map((i) => <div key={i} className="skeleton-line w-2/3" />)}
            </div>
          ) : signalsError ? (
            <p className="text-sm text-[var(--ink-muted)]">{signalsError}</p>
          ) : !hasEmergingSignals ? (
            <p className="text-sm text-[var(--ink-muted)]">
              No emerging entities or topics detected outside your watchlist yet.
            </p>
          ) : (
            <div className="grid gap-4">
              {visibleSuggestedEntities.length > 0 && (
                <div className="grid gap-3">
                  {visibleSuggestedEntities.slice(0, 5).map((entity) => {
                    const alreadyTracked = watchlistIds.has(entity.entity_id);
                    const disabled = alreadyTracked || entityLimitReached || addingId === entity.entity_id;
                    return (
                      <div
                        key={entity.entity_id}
                        className="border border-[var(--border)] bg-[var(--bg-elevated)] p-4"
                      >
                        <div className="flex items-start justify-between gap-4">
                          <div className="min-w-0">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="text-sm font-medium text-[var(--ink)]">{entity.name}</span>
                              <span className="label-caps text-[0.5625rem]">{entity.type.replace(/_/g, ' ')}</span>
                            </div>
                            <p className="text-xs text-[var(--ink-secondary)] mt-2">{entity.reason}</p>
                            <div className="flex items-center gap-3 mt-2 text-[0.625rem] tracking-[0.08em] uppercase text-[var(--ink-muted)]">
                              <span>{entity.mention_count} mentions</span>
                              <span>{entity.source_count} sources</span>
                              <span>{signalTimeAgo(entity.latest_seen_at)}</span>
                              <span>{entity.evidence.length} evidence</span>
                            </div>
                            {entity.evidence.length > 0 && (
                              <p className="text-xs text-[var(--ink-muted)] mt-2 line-clamp-1">
                                {entity.evidence[0].source_name}: {entity.evidence[0].title}
                              </p>
                            )}
                          </div>
                          <div className="flex shrink-0 items-center gap-2">
                            <button
                              onClick={() => addSuggestedEntity(entity)}
                              disabled={disabled}
                              className="border border-[var(--border)] bg-[var(--bg-surface)] px-3 py-1.5 text-[0.625rem] tracking-[0.12em] uppercase text-[var(--ink-secondary)] hover:border-[var(--accent)] hover:text-[var(--accent)] disabled:opacity-50 transition-colors"
                              title={alreadyTracked ? `${entity.name} is already tracked` : `Add ${entity.name} to watchlist`}
                            >
                              {alreadyTracked ? 'Tracked' : addingId === entity.entity_id ? 'Adding...' : 'Add to watchlist'}
                            </button>
                            <Link
                              href={agentPromptHref(`Why is ${entity.name} emerging in recent OpenPulse coverage?`)}
                              className="text-[0.625rem] tracking-[0.12em] uppercase text-[var(--accent)] hover:underline"
                            >
                              Ask PULSE
                            </Link>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {suggestedTopics.length > 0 && (
                <div className="grid gap-2">
                  <div className="label-caps text-[0.625rem]">EMERGING TOPICS</div>
                  {suggestedTopics.slice(0, 4).map((topic) => (
                    <div
                      key={topic.topic}
                      className="flex items-start justify-between gap-4 border border-[var(--border)] bg-[var(--bg-elevated)] p-3"
                    >
                      <div className="min-w-0">
                        <div className="text-sm font-medium text-[var(--ink)]">{topic.label}</div>
                        <p className="text-xs text-[var(--ink-secondary)] mt-1">{topic.reason}</p>
                        <div className="flex items-center gap-3 mt-2 text-[0.625rem] tracking-[0.08em] uppercase text-[var(--ink-muted)]">
                          <span>{topic.article_count} articles</span>
                          <span>{topic.source_count} sources</span>
                          <span>{signalTimeAgo(topic.latest_seen_at)}</span>
                        </div>
                      </div>
                      <Link
                        href={agentPromptHref(`Explain the emerging signal around ${topic.label} using OpenPulse evidence.`)}
                        className="shrink-0 text-[0.625rem] tracking-[0.12em] uppercase text-[var(--accent)] hover:underline"
                      >
                        Ask PULSE
                      </Link>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </section>

        <div>
          <div className="flex items-center border-b border-[var(--border-strong)] pb-2 mb-0 pr-6">
            <span className="label-caps flex-1">ENTITY</span>
            <span className="label-caps w-24 text-right">SCORE</span>
            <span className="label-caps w-16 text-right">TREND</span>
            <span className="label-caps w-28 text-right">ACTION</span>
          </div>
          {watchlist.map((entity) => (
            <div
              key={entity.entity_id}
              className="w-full flex items-center gap-3 py-3 pr-6 border-b border-[var(--border)] hover:bg-[var(--bg-elevated)] transition-colors text-left"
            >
              <button
                onClick={() => {
                  setSelectedEntityId(entity.entity_id);
                  setActiveTab('overview');
                  router.push('/dashboard/entities?id=' + entity.entity_id);
                }}
                className="min-w-0 flex flex-1 items-center text-left cursor-pointer"
              >
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium text-[var(--ink)]">{entity.entity_name}</span>
                  {entity.entity_type && (
                    <span className="label-caps text-[0.5625rem]">{entity.entity_type.replace(/_/g, ' ')}</span>
                  )}
                </span>
                <span
                  className="font-mono text-sm w-24 text-right"
                  style={{ color: scoreColor(entity.current_score) }}
                >
                  {formatScore(entity.current_score)}
                </span>
                <span
                  className="font-mono text-sm w-16 text-right"
                  style={{ color: trendColor(entity.trend) }}
                >
                  {trendChar(entity.trend)}
                </span>
              </button>
              <button
                onClick={() => removeEntity(entity.entity_id)}
                disabled={removingId === entity.entity_id}
                className="w-28 border border-[var(--border)] bg-[var(--bg-surface)] px-3 py-1.5 text-center text-[0.625rem] tracking-[0.12em] uppercase text-[var(--ink-secondary)] hover:border-[var(--accent)] hover:text-[var(--accent)] disabled:opacity-40 transition-colors"
                aria-label={`Remove ${entity.entity_name} from watchlist`}
                title={`Remove ${entity.entity_name} from watchlist`}
              >
                {removingId === entity.entity_id ? 'Removing' : 'Remove'}
              </button>
            </div>
          ))}
          {watchlist.length === 0 && (
            <div className="border border-[var(--border)] bg-[var(--bg-surface)] p-5">
              <p className="text-sm text-[var(--ink)]">No entities tracked yet.</p>
              <p className="text-sm text-[var(--ink-muted)] mt-1">Add entities to start monitoring sentiment, narratives, and alerts.</p>
            </div>
          )}
        </div>
      </div>
      </div>
    );
  }

  // STATE B — Entity detail
  if (detailLoading) {
    return (
      <div style={{ height: 'calc(100vh - 64px)', overflowY: 'auto' }} className="panel-scroll pr-4">
        <div className="space-y-3 pt-6">
          {[1, 2, 3].map((i) => <div key={i} className="skeleton-line w-2/3" />)}
        </div>
      </div>
    );
  }

  if (detailError || !detail) {
    return (
      <div style={{ height: 'calc(100vh - 64px)', overflowY: 'auto' }} className="panel-scroll pr-4">
        <div className="pt-6">
          <button
            onClick={() => {
              setSelectedEntityId(null);
              router.push('/dashboard/entities');
            }}
            className="text-sm text-[var(--ink-muted)] hover:text-[var(--ink)] mb-4 block tracking-[0.08em]"
          >
            ← ALL ENTITIES
          </button>
          <p className="text-sm text-[var(--accent)]">Failed to load entity data. The entity may not exist.</p>
        </div>
      </div>
    );
  }

  return (
    <div style={{ height: 'calc(100vh - 64px)', overflowY: 'auto' }} className="panel-scroll pr-4">
    <div>
      <button
        onClick={() => {
          setSelectedEntityId(null);
          router.push('/dashboard/entities');
        }}
        className="text-sm text-[var(--ink-muted)] hover:text-[var(--ink)] mb-4 block tracking-[0.08em]"
      >
        ← ALL ENTITIES
      </button>

      {/* Header */}
      <div className="flex items-start justify-between mb-8">
        <div>
          <h1 className="font-display text-3xl font-bold text-[var(--ink)]">{detail.entity.name}</h1>
          <span className="label-caps mt-1 block">{detail.entity.type.replace(/_/g, ' ')}</span>
        </div>
        <div className="text-right">
          <span
            className="font-mono text-3xl font-medium"
            style={{ color: scoreColor(detail.current_score) }}
          >
            {formatScore(detail.current_score)}
          </span>
          <span
            className="block font-mono text-sm mt-1"
            style={{ color: trendColor(detail.trend) }}
          >
            {trendChar(detail.trend)} {detail.trend}
          </span>
        </div>
      </div>

      <hr className="border-[var(--border)] mb-0" />

      {/* Tab navigation */}
      <div className="flex items-center gap-6 mb-8">
        {(['overview', 'articles', 'alerts'] as TabKey[]).map((tab) => {
          const isActive = activeTab === tab;
          return (
            <button
              key={tab}
              onClick={() => setActiveTab(tab)}
              className="py-3 text-[0.75rem] font-medium tracking-[0.1em] uppercase transition-colors cursor-pointer"
              style={{
                color: isActive ? 'var(--ink)' : 'var(--ink-muted)',
                borderBottom: isActive ? '1px solid var(--accent)' : '1px solid transparent',
              }}
            >
              {tab}
            </button>
          );
        })}
      </div>

      {/* OVERVIEW tab */}
      {activeTab === 'overview' && (
        <>
          <div className="mb-8">
            <h2 className="label-caps mb-4">30-DAY SENTIMENT</h2>
            {detail.sentiment_history.length < 2 ? (
              <div className="bg-[var(--bg-surface)] border border-[var(--border)] p-6">
                <p className="text-sm text-[var(--ink-muted)]">
                  Sentiment tracking began recently.
                  Check back after the next pipeline run.
                </p>
                {detail.sentiment_history.length === 1 && (
                  <p className="font-mono text-sm text-[var(--ink-secondary)] mt-2">
                    Latest score: {detail.sentiment_history[0].score.toFixed(2)} ({detail.sentiment_history[0].date})
                  </p>
                )}
              </div>
            ) : (
              <div className="bg-[var(--bg-surface)] border border-[var(--border)] p-4" style={{ height: 280 }}>
                <ResponsiveContainer width="100%" height="100%">
                  <LineChart data={detail.sentiment_history} margin={{ top: 10, right: 10, bottom: 0, left: -20 }}>
                    <CartesianGrid stroke="var(--border)" strokeDasharray="3 3" />
                    <XAxis
                      dataKey="date"
                      tick={{ fontSize: 10, fill: 'var(--ink-muted)', fontFamily: 'var(--font-ibm-plex-mono)' }}
                      tickFormatter={(val: string) => val.slice(5)}
                    />
                    <YAxis
                      domain={[-2, 2]}
                      tick={{ fontSize: 10, fill: 'var(--ink-muted)', fontFamily: 'var(--font-ibm-plex-mono)' }}
                    />
                    <ReferenceLine y={0} stroke="var(--border-strong)" strokeWidth={1} />
                    <Tooltip
                      contentStyle={{
                        background: 'var(--bg-surface)',
                        border: '1px solid var(--border)',
                        fontSize: 12,
                        fontFamily: 'var(--font-ibm-plex-mono)',
                      }}
                    />
                    <Line
                      type="monotone"
                      dataKey="score"
                      stroke="var(--ink)"
                      strokeWidth={1.5}
                      dot={{ r: 2, fill: 'var(--ink)' }}
                      activeDot={{ r: 3 }}
                    />
                  </LineChart>
                </ResponsiveContainer>
              </div>
            )}
          </div>

          <div className="mb-8">
            <h2 className="label-caps mb-4">ACTIVE NARRATIVES</h2>
            {detail.narratives.length === 0 ? (
              <p className="text-sm text-[var(--ink-muted)]">No active narratives detected for this entity.</p>
            ) : (
              <div>
                {detail.narratives.map((narrative) => (
                  <div key={narrative.id} className="py-3 border-b border-[var(--border)]">
                    <p className="text-sm font-medium text-[var(--ink)]">
                      {cleanNarrativeLabel(narrative.label)}
                    </p>
                    <div className="flex items-center gap-3 mt-1.5">
                      <span
                        className="text-[0.625rem] tracking-[0.1em] uppercase px-1.5 py-0.5"
                        style={{
                          color: narrativeTypeColor(narrative.type),
                          border: `1px solid ${narrativeTypeColor(narrative.type)}`,
                          borderRadius: '2px',
                        }}
                      >
                        {narrativeTypeBadge(narrative.type)}
                      </span>
                      <span className="font-mono text-xs text-[var(--ink-secondary)]">
                        {narrative.magnitude > 0 ? '+' : ''}{narrative.magnitude.toFixed(1)}σ
                      </span>
                      <span className="text-xs text-[var(--ink-muted)]">
                        {timeAgo(narrative.detected_at)}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </>
      )}

      {/* ARTICLES tab */}
      {activeTab === 'articles' && (
        <div>
          <h2 className="label-caps mb-4">RECENT COVERAGE</h2>
          {detail.top_articles.length === 0 ? (
            <p className="text-sm text-[var(--ink-muted)]">No recent articles found for this entity.</p>
          ) : (
            <div>
              {detail.top_articles.map((article) => (
                <div key={article.id} className="py-3 border-b border-[var(--border)]">
                  <span className="label-caps text-[0.5625rem] block mb-1">{article.source}</span>
                  {article.url ? (
                    <a
                      href={article.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="font-display text-sm font-medium text-[var(--ink)] hover:text-[var(--accent)] transition-colors"
                    >
                      {article.title}
                    </a>
                  ) : (
                    <span className="font-display text-sm font-medium text-[var(--ink)]">{article.title}</span>
                  )}
                  <span className="font-mono text-xs text-[var(--ink-muted)] ml-3">
                    {article.published_at ? timeAgo(article.published_at) : ''}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* ALERTS tab */}
      {activeTab === 'alerts' && (() => {
        const rulesForEntity = alertRules.filter((r) => r.entity_id === selectedEntityId);
        const eventsForEntity = alertEvents
          .filter((e) => e.entity_name === detail.entity.name)
          .sort((a, b) => new Date(b.triggered_at).getTime() - new Date(a.triggered_at).getTime());

        if (rulesForEntity.length === 0 && eventsForEntity.length === 0) {
          return (
            <div>
              <p className="text-sm text-[var(--ink-muted)]">No alerts configured for this entity.</p>
            </div>
          );
        }

        return (
          <div>
            {rulesForEntity.length > 0 && (
              <>
                <h2 className="label-caps mb-4">ALERT RULES</h2>
                <div className="mb-8">
                  <div className="flex items-center border-b border-[var(--border-strong)] pb-2">
                    <span className="label-caps flex-1">CONDITION</span>
                    <span className="label-caps w-24 text-right">THRESHOLD</span>
                    <span className="label-caps w-32 text-right">LAST TRIGGERED</span>
                    <span className="label-caps w-20 text-right">STATUS</span>
                  </div>
                  {rulesForEntity.map((rule) => (
                    <div key={rule.id} className="flex items-center py-3 border-b border-[var(--border)]">
                      <span className="text-sm text-[var(--ink)] flex-1">
                        {rule.condition_type.replace(/_/g, ' ')}
                      </span>
                      <span className="font-mono text-sm text-[var(--ink-secondary)] w-24 text-right">
                        {rule.threshold_value}
                      </span>
                      <span className="text-sm text-[var(--ink-muted)] w-32 text-right">
                        {rule.last_triggered_at
                          ? timeAgo(rule.last_triggered_at)
                          : '—'}
                      </span>
                      <span
                        className="label-caps text-[0.5625rem] w-20 text-right"
                        style={{ color: rule.is_active ? 'var(--positive)' : 'var(--ink-muted)' }}
                      >
                        {rule.is_active ? 'ACTIVE' : 'PAUSED'}
                      </span>
                    </div>
                  ))}
                </div>
              </>
            )}

            {eventsForEntity.length > 0 && (
              <>
                <h2 className="label-caps mb-4">RECENT TRIGGERS</h2>
                <div>
                  {eventsForEntity.map((e) => (
                    <div key={e.id} className="py-3 border-b border-[var(--border)]">
                      <p className="text-sm text-[var(--ink)]">{e.description}</p>
                      <div className="flex items-center gap-3 mt-1">
                        <span className="label-caps text-[0.5625rem]">{e.condition_type.replace(/_/g, ' ')}</span>
                        <span className="label-caps text-[0.5625rem]" style={{ color: 'var(--negative)' }}>
                          {e.severity.toUpperCase()}
                        </span>
                        <span className="font-mono text-xs text-[var(--ink-muted)]">
                          {timeAgo(e.triggered_at)}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              </>
            )}
          </div>
        );
      })()}
    </div>
    </div>
  );
}
