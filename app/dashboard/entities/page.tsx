'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useSearchParams, useRouter } from 'next/navigation';
import {
  LineChart,
  Line,
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
  ReferenceLine,
} from 'recharts';
import { cleanNarrativeLabel } from '@/lib/utils/narratives';
import { DirectoryResults } from './directory-results';
import EntityEvidencePanel from './entity-evidence-panel';
import type { DashboardEntityEvidence } from '@/lib/entities/dashboard-evidence';

interface SparkPoint {
  date: string;
  score: number;
}

interface VolumePoint {
  date: string;
  volume: number;
}

interface WatchlistEntity {
  entity_id: string;
  entity_name: string;
  entity_type?: string;
  current_score: number | null;
  trend: 'rising' | 'falling' | 'stable';
  last_updated: string | null;
  article_count_7d?: number;
  article_count_30d?: number;
  volume_trend?: 'rising' | 'falling' | 'stable';
  sparkline_data?: SparkPoint[];
  volume_history?: VolumePoint[];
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
  evidence: DashboardEntityEvidence | null;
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
  if (score === null) return 'var(--op-text-meta)';
  if (score > 0.1) return 'var(--op-positive)';
  if (score < -0.1) return 'var(--op-negative)';
  return 'var(--op-text-label)';
}

function trendChar(trend: string): string {
  if (trend === 'rising') return '↑';
  if (trend === 'falling') return '↓';
  return '→';
}

function trendColor(trend: string): string {
  if (trend === 'rising') return 'var(--op-positive)';
  if (trend === 'falling') return 'var(--op-negative)';
  return 'var(--op-text-label)';
}

function narrativeValenceColor(type: string): string {
  if (type.includes('negative') || type.includes('decline')) return 'var(--op-negative)';
  if (type.includes('positive') || type.includes('recovery')) return 'var(--op-positive)';
  return 'var(--op-neutral)';
}

function narrativeValenceLabel(type: string): string {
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

const TYPE_ORDER = ['political_party', 'person', 'company', 'industry', 'institution', 'context'];
const TYPE_LABELS: Record<string, string> = {
  political_party: 'POLITICAL PARTIES',
  person: 'PEOPLE',
  company: 'COMPANIES',
  industry: 'INDUSTRIES',
  institution: 'INSTITUTIONS',
  context: 'LOCATIONS',
};

function typeGroupLabel(type: string | undefined): string {
  if (!type) return 'OTHER';
  return TYPE_LABELS[type] ?? type.replace(/_/g, ' ').toUpperCase();
}
function typeLabel(type:string):string{return type==='context'?'location':type.replace(/_/g,' ');}

function typeRank(type: string | undefined): number {
  const idx = type ? TYPE_ORDER.indexOf(type) : -1;
  return idx === -1 ? TYPE_ORDER.length : idx;
}

function addLabel(alreadyTracked: boolean, adding: boolean): string {
  if (alreadyTracked) return 'TRACKED';
  return adding ? 'ADDING…' : 'ADD';
}

function topSources(articles: TopArticle[]): string {
  const counts = new Map<string, number>();
  for (const article of articles) {
    counts.set(article.source, (counts.get(article.source) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([source]) => source)
    .join(' · ');
}

/* Inline sentiment sparkline per DESIGN.md §6.8 — 1px stroke, no fill,
   no dots, no animation, colored by direction of travel */
function Sparkline({ points }: { points: SparkPoint[] }) {
  if (points.length < 2) {
    return <span style={{ fontFamily: 'var(--op-font-data)', fontSize: 10, color: 'var(--op-text-meta)' }}>—</span>;
  }
  const W = 50;
  const H = 16;
  const PAD = 1.5;
  const scores = points.map((p) => p.score);
  const min = Math.min(...scores);
  const max = Math.max(...scores);
  const span = max - min || 1;
  const step = W / (points.length - 1);
  const pts = points
    .map((p, i) => `${(i * step).toFixed(1)},${(H - PAD - ((p.score - min) / span) * (H - 2 * PAD)).toFixed(1)}`)
    .join(' ');
  const delta = scores[scores.length - 1] - scores[0];
  let color = 'var(--op-text-label)';
  if (delta > 0.02) color = 'var(--op-positive)';
  if (delta < -0.02) color = 'var(--op-negative)';
  return (
    <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} aria-hidden="true">
      <polyline points={pts} fill="none" stroke={color} strokeWidth={1} />
    </svg>
  );
}

const CHART_TICK = { fontSize: 10, fill: 'var(--op-text-label)', fontFamily: 'var(--op-font-data)' };
const CHART_TOOLTIP = {
  background: 'var(--op-surface)',
  border: '1px solid var(--op-border)',
  borderRadius: 4,
  fontSize: 11,
  fontFamily: 'var(--op-font-data)',
};

export default function EntitiesPage() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const selectedEntityId = searchParams.get('id');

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
    const controller = new AbortController();
    setDetailLoading(true);
    setDetailError(false);
    fetch(`/api/dashboard/entity/${selectedEntityId}`, { signal: controller.signal })
      .then((r) => {
        if (!r.ok) throw new Error('Failed');
        return r.json();
      })
      .then((data) => {
        if (controller.signal.aborted) return;
        if (data.entity?.id !== selectedEntityId) throw new Error('ENTITY_RESPONSE_MISMATCH');
        setDetail(data);
        setDetailLoading(false);
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setDetailError(true);
        setDetailLoading(false);
      });
    return () => controller.abort();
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

  const openEntity = (entityId: string) => {
    setActiveTab('overview');
    router.push('/dashboard/entities?id=' + entityId);
  };

  const styles = (
    <style>{`
      .op-ent-label {
        font-size: 10px;
        letter-spacing: 0.08em;
        text-transform: uppercase;
        color: var(--op-text-label);
        font-weight: 500;
      }
      .op-ent-meta {
        font-size: 10px;
        letter-spacing: 0.06em;
        text-transform: uppercase;
        color: var(--op-text-meta);
      }
      .op-ent-action {
        background: none;
        border: none;
        padding: 0;
        cursor: pointer;
        font-family: var(--op-font-body);
        font-size: 10px;
        letter-spacing: 0.1em;
        text-transform: uppercase;
        color: var(--op-text-label);
        transition: color var(--op-motion-fast);
      }
      .op-ent-action:hover { color: var(--op-text-primary); }
      .op-ent-action:disabled { opacity: 0.4; cursor: default; }
      .op-ent-action:disabled:hover { color: var(--op-text-label); }
      .op-ent-ask {
        font-size: 10px;
        letter-spacing: 0.1em;
        text-transform: uppercase;
        color: var(--op-brand);
        text-decoration: none;
        white-space: nowrap;
      }
      .op-ent-ask:hover { text-decoration: underline; }
      .op-ent-head-row {
        display: flex;
        align-items: center;
        padding: 0 10px 8px;
        border-bottom: 1px solid var(--op-border);
      }
      .op-ent-group-row {
        padding: 14px 10px 6px;
        border-top: 1px solid var(--op-border);
      }
      .op-ent-group-row:first-of-type { border-top: none; }
      .op-ent-row {
        display: flex;
        align-items: center;
        min-height: 44px;
        padding: 0 10px;
        transition: background var(--op-motion-fast);
      }
      .op-ent-row.alt { background: var(--op-surface-alt); }
      .op-ent-row:hover { background: var(--op-surface); }
      .op-ent-rowbtn {
        flex: 1;
        min-width: 0;
        display: flex;
        align-items: center;
        background: none;
        border: none;
        padding: 0;
        cursor: pointer;
        text-align: left;
        font-family: var(--op-font-body);
        color: inherit;
      }
      .op-ent-name {
        flex: 1;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        font-size: 13px;
        font-weight: 500;
        color: var(--op-text-primary);
      }
      .op-ent-col-vol { width: 84px; text-align: right; font-family: var(--op-font-data); font-size: 12px; color: var(--op-text-data); }
      .op-ent-col-vol .arrow { color: var(--op-text-label); }
      .op-ent-col-score { width: 72px; text-align: right; font-family: var(--op-font-data); font-size: 13px; }
      .op-ent-col-spark { width: 74px; display: flex; justify-content: flex-end; }
      .op-ent-col-trend { width: 48px; text-align: right; font-family: var(--op-font-data); font-size: 13px; }
      .op-ent-col-action { width: 84px; text-align: right; }
      .op-ent-signal-row {
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        gap: 16px;
        padding: 12px 0;
        border-bottom: 1px solid var(--op-border);
      }
      .op-ent-kpis {
        display: grid;
        grid-template-columns: repeat(3, minmax(0, 1fr));
        border-top: 1px solid var(--op-border);
        border-bottom: 1px solid var(--op-border);
        margin: 16px 0 24px;
      }
      .op-ent-kpi { padding: 14px 16px; min-width: 0; }
      .op-ent-kpi + .op-ent-kpi { border-left: 1px solid var(--op-border); }
      .op-ent-kpi-value {
        font-family: var(--op-font-data);
        font-weight: 700;
        font-size: 20px;
        line-height: 22px;
        color: var(--op-text-data);
      }
      .op-ent-kpi-value.src {
        font-family: var(--op-font-body);
        font-weight: 500;
        font-size: 12px;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .op-ent-kpi-label {
        margin-top: 4px;
        font-size: 10px;
        letter-spacing: 0.06em;
        text-transform: uppercase;
        color: var(--op-text-label);
      }
      .op-ent-dot {
        display: inline-block;
        width: 6px;
        height: 6px;
        border-radius: 50%;
        margin-right: 6px;
        vertical-align: middle;
      }
      .op-ent-tab {
        background: none;
        border: none;
        border-bottom: 1px solid transparent;
        padding: 12px 0;
        cursor: pointer;
        font-family: var(--op-font-body);
        font-size: 11px;
        letter-spacing: 0.1em;
        text-transform: uppercase;
        color: var(--op-text-label);
        transition: color var(--op-motion-fast);
      }
      .op-ent-tab:hover { color: var(--op-text-primary); }
      .op-ent-tab.active { color: var(--op-text-primary); border-bottom-color: var(--op-brand); }
      .op-ent-cta {
        background: var(--op-brand);
        color: var(--op-on-brand);
        border: none;
        border-radius: var(--op-radius-none);
        padding: 9px 16px;
        cursor: pointer;
        font-family: var(--op-font-body);
        font-size: 11px;
        font-weight: 500;
        letter-spacing: 0.1em;
        text-transform: uppercase;
      }
      .op-ent-input {
        width: 100%;
        background: transparent;
        border: 1px solid var(--op-border);
        border-radius: var(--op-radius-none);
        padding: 10px 12px;
        font-family: var(--op-font-body);
        font-size: 13px;
        color: var(--op-text-primary);
        outline: none;
      }
      .op-ent-input::placeholder { color: var(--op-text-meta); }
      .op-ent-input:focus { border-color: var(--op-text-label); }
    `}</style>
  );

  if (error) {
    return (
      <div style={{ height: 'calc(100vh - 64px)', overflowY: 'auto' }} className="panel-scroll pr-4">
        {styles}
        <div className="pt-6">
          <button onClick={loadWatchlist} className="op-ent-action">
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
    const sortedWatchlist = [...watchlist].sort((a, b) => typeRank(a.entity_type) - typeRank(b.entity_type));
    const rows: Array<{ divider: string | null; entity: WatchlistEntity; alt: boolean }> = [];
    let lastGroup: string | null = null;
    let rowIndex = 0;
    for (const entity of sortedWatchlist) {
      const group = typeGroupLabel(entity.entity_type);
      const divider = group === lastGroup ? null : group;
      rows.push({ divider, entity, alt: rowIndex % 2 === 1 });
      lastGroup = group;
      rowIndex += 1;
    }

    return (
      <div
        style={{ height: 'calc(100vh - 64px)', overflowY: 'auto', overflowX: 'hidden', paddingRight: 16 }}
        className="panel-scroll"
      >
        {styles}
        <div style={{ display: 'grid', gap: 24, paddingBottom: 88, maxWidth: 1180 }}>
          <div className="flex items-end justify-between gap-4 pt-1">
            <div>
              <h1 style={{ fontFamily: 'var(--op-font-display)', fontSize: 28, fontWeight: 600, color: 'var(--op-text-primary)' }}>
                Entities
              </h1>
              <p className="mt-1" style={{ fontSize: 13, color: 'var(--op-text-label)' }}>
                Manage the entities your organisation is tracking across sentiment, narratives, alerts, and briefings.
              </p>
              <p className="op-ent-meta mt-3">
                {watchlist.length} OF {entityLimit} ENTITIES TRACKED
              </p>
            </div>
            <button
              onClick={() => {
                setSearchOpen((open) => !open);
                setManageError(null);
                setSearchResults([]);
              }}
              className="op-ent-cta shrink-0"
              title="Add entity to watchlist"
            >
              Add entity
            </button>
          </div>

          {searchOpen && (
            <div style={{ borderTop: '1px solid var(--op-border)', paddingTop: 16, maxWidth: 640 }}>
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => {
                  setSearchQuery(e.target.value);
                  setManageError(null);
                }}
                placeholder="Search entities to add…"
                className="op-ent-input"
              />
              {searching && <p className="op-ent-meta mt-2">SEARCHING…</p>}

              {manageError && (
                <p className="mt-3" style={{ fontSize: 12, color: 'var(--op-negative)' }}>{manageError}</p>
              )}

              {entityLimitReached && (
                <p className="mt-3" style={{ fontSize: 12, color: 'var(--op-text-label)' }}>
                  Entity limit reached for your plan.
                </p>
              )}

              {searchQuery.trim().length > 0 && !searching && searchResults.length === 0 && (
                <p className="mt-3" style={{ fontSize: 12, color: 'var(--op-text-label)' }}>No matching entities available to track.</p>
              )}

              {searchResults.length > 0 && (
                <div className="mt-3">
                  {searchResults.map((entity) => {
                    const alreadyTracked = watchlistIds.has(entity.id);
                    const disabled = alreadyTracked || entityLimitReached || addingId === entity.id;
                    const secondary = entity.description || (entity.aliases?.length ? entity.aliases.join(', ') : null);

                    return (
                      <div key={entity.id} className="op-ent-signal-row">
                        <div className="min-w-0 flex-1">
                          <div className="flex items-baseline gap-2">
                            <span style={{ fontSize: 13, fontWeight: 500, color: 'var(--op-text-primary)' }}>{entity.name}</span>
                            <span className="op-ent-meta">{typeLabel(entity.type)}</span>
                          </div>
                          {secondary && (
                            <p className="mt-1 line-clamp-2" style={{ fontSize: 12, color: 'var(--op-text-label)' }}>{secondary}</p>
                          )}
                        </div>
                        <button
                          onClick={() => addEntity(entity)}
                          disabled={disabled}
                          className="op-ent-action shrink-0 pt-1"
                          title={alreadyTracked ? `${entity.name} is already tracked` : `Add ${entity.name} to watchlist`}
                        >
                          {addLabel(alreadyTracked, addingId === entity.id)}
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
              <DirectoryResults query={searchQuery} />
            </div>
          )}

          <section>
            <div
              className="flex items-baseline justify-between gap-4"
              style={{ borderBottom: '1px solid var(--op-border)', paddingBottom: 10 }}
            >
              <div>
                <span className="op-ent-label">SUGGESTED TO TRACK</span>
                <p className="mt-1" style={{ fontSize: 12, color: 'var(--op-text-label)' }}>
                  Untracked entities and topics gaining momentum in recent OpenPulse coverage.
                </p>
              </div>
              <button onClick={loadEmergingSignals} className="op-ent-action shrink-0">
                Refresh
              </button>
            </div>

            {signalsLoading && (
              <div className="space-y-3 pt-4">
                {[1, 2].map((i) => <div key={i} className="skeleton-line w-2/3" />)}
              </div>
            )}
            {!signalsLoading && signalsError && (
              <p className="pt-4" style={{ fontSize: 12, color: 'var(--op-text-label)' }}>{signalsError}</p>
            )}
            {!signalsLoading && !signalsError && !hasEmergingSignals && (
              <p className="pt-4" style={{ fontSize: 12, color: 'var(--op-text-label)' }}>
                No emerging entities or topics detected outside your watchlist yet.
              </p>
            )}
            {!signalsLoading && !signalsError && hasEmergingSignals && (
              <div>
                {visibleSuggestedEntities.slice(0, 5).map((entity) => {
                  const alreadyTracked = watchlistIds.has(entity.entity_id);
                  const disabled = alreadyTracked || entityLimitReached || addingId === entity.entity_id;
                  return (
                    <div key={entity.entity_id} className="op-ent-signal-row">
                      <div className="min-w-0 flex-1">
                        <div className="op-ent-meta">
                          {entity.mention_count} MENTIONS · {entity.source_count} SOURCES · {signalTimeAgo(entity.latest_seen_at)}
                        </div>
                        <div className="mt-1 flex items-baseline gap-2">
                          <span style={{ fontSize: 13, fontWeight: 500, color: 'var(--op-text-primary)' }}>{entity.name}</span>
                          <span className="op-ent-meta">{typeLabel(entity.type)}</span>
                        </div>
                        <p className="mt-1" style={{ fontSize: 12, color: 'var(--op-text-label)' }}>{entity.reason}</p>
                      </div>
                      <div className="flex shrink-0 items-center gap-4 pt-4">
                        <button
                          onClick={() => addSuggestedEntity(entity)}
                          disabled={disabled}
                          className="op-ent-action"
                          title={alreadyTracked ? `${entity.name} is already tracked` : `Add ${entity.name} to watchlist`}
                        >
                          {addLabel(alreadyTracked, addingId === entity.entity_id)}
                        </button>
                        <Link
                          href={agentPromptHref(`Why is ${entity.name} emerging in recent OpenPulse coverage?`)}
                          className="op-ent-ask"
                        >
                          ASK PULSE →
                        </Link>
                      </div>
                    </div>
                  );
                })}

                {suggestedTopics.length > 0 && (
                  <>
                    <div className="op-ent-label" style={{ padding: '14px 0 4px' }}>EMERGING TOPICS</div>
                    {suggestedTopics.slice(0, 4).map((topic) => (
                      <div key={topic.topic} className="op-ent-signal-row">
                        <div className="min-w-0 flex-1">
                          <div className="op-ent-meta">
                            {topic.article_count} ARTICLES · {topic.source_count} SOURCES · {signalTimeAgo(topic.latest_seen_at)}
                          </div>
                          <div className="mt-1" style={{ fontSize: 13, fontWeight: 500, color: 'var(--op-text-primary)' }}>
                            {topic.label}
                          </div>
                          <p className="mt-1" style={{ fontSize: 12, color: 'var(--op-text-label)' }}>{topic.reason}</p>
                        </div>
                        <Link
                          href={agentPromptHref(`Explain the emerging signal around ${topic.label} using OpenPulse evidence.`)}
                          className="op-ent-ask shrink-0 pt-4"
                        >
                          ASK PULSE →
                        </Link>
                      </div>
                    ))}
                  </>
                )}
              </div>
            )}
          </section>

          <section>
            <div className="op-ent-head-row">
              <span className="op-ent-label" style={{ flex: 1 }}>ENTITY</span>
              <span className="op-ent-label op-ent-col-vol" style={{ fontFamily: 'var(--op-font-body)', color: 'var(--op-text-label)' }}>7D VOL</span>
              <span className="op-ent-label op-ent-col-score" style={{ fontFamily: 'var(--op-font-body)', color: 'var(--op-text-label)' }}>SCORE</span>
              <span className="op-ent-label op-ent-col-spark" style={{ fontFamily: 'var(--op-font-body)' }}>14-D</span>
              <span className="op-ent-label op-ent-col-trend" style={{ fontFamily: 'var(--op-font-body)', color: 'var(--op-text-label)' }}>TREND</span>
              <span className="op-ent-label op-ent-col-action">ACTION</span>
            </div>
            {rows.map(({ divider, entity, alt }) => (
              <div key={entity.entity_id}>
                {divider && (
                  <div className="op-ent-group-row">
                    <span className="op-ent-label">{divider}</span>
                  </div>
                )}
                <div className={alt ? 'op-ent-row alt' : 'op-ent-row'}>
                  <button
                    onClick={() => openEntity(entity.entity_id)}
                    className="op-ent-rowbtn"
                    title={`Open ${entity.entity_name}`}
                  >
                    <span className="op-ent-name">{entity.entity_name}</span>
                    <span className="op-ent-col-vol">
                      {entity.article_count_7d ?? '—'}
                      <span className="arrow"> {trendChar(entity.volume_trend ?? 'stable')}</span>
                    </span>
                    <span className="op-ent-col-score" style={{ color: scoreColor(entity.current_score) }}>
                      {formatScore(entity.current_score)}
                    </span>
                    <span className="op-ent-col-spark">
                      <Sparkline points={entity.sparkline_data ?? []} />
                    </span>
                    <span className="op-ent-col-trend" style={{ color: trendColor(entity.trend) }}>
                      {trendChar(entity.trend)}
                    </span>
                  </button>
                  <span className="op-ent-col-action">
                    <button
                      onClick={() => removeEntity(entity.entity_id)}
                      disabled={removingId === entity.entity_id}
                      className="op-ent-action"
                      aria-label={`Remove ${entity.entity_name} from watchlist`}
                      title={`Remove ${entity.entity_name} from watchlist`}
                    >
                      {removingId === entity.entity_id ? 'Removing' : 'Remove'}
                    </button>
                  </span>
                </div>
              </div>
            ))}
            {watchlist.length === 0 && (
              <div className="pt-4">
                <p style={{ fontSize: 13, color: 'var(--op-text-primary)' }}>No entities tracked yet.</p>
                <p className="mt-1" style={{ fontSize: 12, color: 'var(--op-text-label)' }}>
                  Add entities to start monitoring sentiment, narratives, and alerts.
                </p>
              </div>
            )}
          </section>
        </div>
      </div>
    );
  }

  // STATE B — Entity detail
  if (detailLoading || (!detailError && detail?.entity.id !== selectedEntityId)) {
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
        {styles}
        <div className="pt-6">
          <button onClick={() => router.push('/dashboard/entities')} className="op-ent-action mb-4 block">
            ← All entities
          </button>
          <p style={{ fontSize: 13, color: 'var(--op-negative)' }}>Failed to load entity data. The entity may not exist.</p>
        </div>
      </div>
    );
  }

  const watchlistEntry = watchlist.find((entity) => entity.entity_id === selectedEntityId) ?? null;
  const volumeByDate = new Map((watchlistEntry?.volume_history ?? []).map((point) => [point.date, point.volume]));
  const volumeData = detail.sentiment_history.map((point) => ({
    date: point.date,
    volume: volumeByDate.get(point.date) ?? 0,
  }));
  const hasVolumeStrip = detail.sentiment_history.length >= 2 && volumeData.some((point) => point.volume > 0);
  const sources = topSources(detail.top_articles);

  return (
    <div style={{ height: 'calc(100vh - 64px)', overflowY: 'auto' }} className="panel-scroll pr-4">
    {styles}
    <div>
      <button onClick={() => router.push('/dashboard/entities')} className="op-ent-action mb-4 block">
        ← All entities
      </button>

      {/* Header */}
      <div className="flex items-start justify-between mb-4">
        <div>
          <h1 style={{ fontFamily: 'var(--op-font-display)', fontSize: 28, fontWeight: 600, color: 'var(--op-text-primary)' }}>
            {detail.entity.name}
          </h1>
          <span className="op-ent-meta mt-1 block">{typeLabel(detail.entity.type)}</span>
        </div>
        <div className="text-right">
          <span
            style={{ fontFamily: 'var(--op-font-data)', fontSize: 28, fontWeight: 700, color: scoreColor(detail.current_score) }}
          >
            {formatScore(detail.current_score)}
          </span>
          <span
            className="block mt-1"
            style={{ fontFamily: 'var(--op-font-data)', fontSize: 12, color: trendColor(detail.trend) }}
          >
            {trendChar(detail.trend)} {detail.trend}
          </span>
        </div>
      </div>

      {/* Coverage KPI strip — counts from the watchlist payload, sources from fetched coverage */}
      <div className="op-ent-kpis">
        <div className="op-ent-kpi">
          <div className="op-ent-kpi-value">{watchlistEntry?.article_count_7d ?? '—'}</div>
          <div className="op-ent-kpi-label">7D Articles</div>
        </div>
        <div className="op-ent-kpi">
          <div className="op-ent-kpi-value">{watchlistEntry?.article_count_30d ?? '—'}</div>
          <div className="op-ent-kpi-label">30D Articles</div>
        </div>
        <div className="op-ent-kpi">
          <div className="op-ent-kpi-value src" title={sources || undefined}>{sources || '—'}</div>
          <div className="op-ent-kpi-label">Top Sources</div>
        </div>
      </div>

      {/* Tab navigation */}
      <div className="flex items-center gap-6 mb-6" style={{ borderBottom: '1px solid var(--op-border)' }}>
        {(['overview', 'articles', 'alerts'] as TabKey[]).map((tab) => (
          <button
            key={tab}
            onClick={() => setActiveTab(tab)}
            className={activeTab === tab ? 'op-ent-tab active' : 'op-ent-tab'}
          >
            {tab}
          </button>
        ))}
      </div>

      {/* OVERVIEW tab */}
      {activeTab === 'overview' && (
        <>
          <div className="mb-8">
            <h2 className="op-ent-label mb-3">30-DAY SENTIMENT</h2>
            {detail.sentiment_history.length < 2 ? (
              <div>
                <p style={{ fontSize: 12, color: 'var(--op-text-label)' }}>
                  Sentiment tracking began recently.
                  Check back after the next pipeline run.
                </p>
                {detail.sentiment_history.length === 1 && (
                  <p className="mt-2" style={{ fontFamily: 'var(--op-font-data)', fontSize: 12, color: 'var(--op-text-primary)' }}>
                    Latest score: {detail.sentiment_history[0].score.toFixed(2)} ({detail.sentiment_history[0].date})
                  </p>
                )}
              </div>
            ) : (
              <>
                <div style={{ height: 260 }}>
                  <ResponsiveContainer width="100%" height="100%">
                    <LineChart data={detail.sentiment_history} margin={{ top: 10, right: 10, bottom: 0, left: -20 }}>
                      <CartesianGrid stroke="var(--op-border)" />
                      <XAxis
                        dataKey="date"
                        tick={CHART_TICK}
                        tickLine={false}
                        axisLine={{ stroke: 'var(--op-border)' }}
                        tickFormatter={(val: string) => val.slice(5)}
                      />
                      <YAxis
                        domain={[-2, 2]}
                        tick={CHART_TICK}
                        tickLine={false}
                        axisLine={false}
                      />
                      <ReferenceLine y={0} stroke="var(--op-border)" strokeWidth={1} />
                      <Tooltip contentStyle={CHART_TOOLTIP} labelStyle={{ color: 'var(--op-text-label)' }} />
                      <Line
                        type="monotone"
                        dataKey="score"
                        stroke="var(--op-text-primary)"
                        strokeWidth={1.5}
                        dot={false}
                        activeDot={{ r: 3 }}
                        isAnimationActive={false}
                      />
                    </LineChart>
                  </ResponsiveContainer>
                </div>
                {hasVolumeStrip && (
                  <div className="mt-2">
                    <div className="op-ent-meta" style={{ paddingLeft: 44 }}>SCORED MENTIONS / DAY</div>
                    <div style={{ height: 64 }}>
                      <ResponsiveContainer width="100%" height="100%">
                        <BarChart data={volumeData} margin={{ top: 4, right: 10, bottom: 0, left: -20 }}>
                          <XAxis dataKey="date" tick={false} tickLine={false} axisLine={{ stroke: 'var(--op-border)' }} height={4} />
                          <YAxis tick={CHART_TICK} tickLine={false} axisLine={false} allowDecimals={false} width={60} />
                          <Tooltip contentStyle={CHART_TOOLTIP} labelStyle={{ color: 'var(--op-text-label)' }} cursor={{ fill: 'var(--op-surface)' }} />
                          <Bar dataKey="volume" fill="var(--op-surface-alt)" stroke="var(--op-border)" isAnimationActive={false} />
                        </BarChart>
                      </ResponsiveContainer>
                    </div>
                  </div>
                )}
              </>
            )}
          </div>

          <div className="mb-8">
            <h2 className="op-ent-label mb-3">ACTIVE NARRATIVES</h2>
            {detail.narratives.length === 0 ? (
              <p style={{ fontSize: 12, color: 'var(--op-text-label)' }}>No active narratives detected for this entity.</p>
            ) : (
              <div>
                {detail.narratives.map((narrative) => (
                  <div key={narrative.id} className="py-3" style={{ borderBottom: '1px solid var(--op-border)' }}>
                    <p style={{ fontSize: 13, fontWeight: 500, color: 'var(--op-text-primary)' }}>
                      {cleanNarrativeLabel(narrative.label)}
                    </p>
                    <div className="flex items-center gap-3 mt-1.5">
                      <span style={{ fontSize: 10, letterSpacing: '0.08em', color: 'var(--op-text-label)' }}>
                        <span className="op-ent-dot" style={{ background: narrativeValenceColor(narrative.type) }} />
                        {narrativeValenceLabel(narrative.type)}
                      </span>
                      <span style={{ fontFamily: 'var(--op-font-data)', fontSize: 11, color: 'var(--op-text-primary)' }}>
                        {narrative.magnitude > 0 ? '+' : ''}{narrative.magnitude.toFixed(1)}σ
                      </span>
                      <span className="op-ent-meta">{timeAgo(narrative.detected_at)}</span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </>
      )}

      {activeTab === 'overview' && <EntityEvidencePanel entityId={detail.entity.id} initialEvidence={detail.evidence ?? null} />}

      {/* ARTICLES tab */}
      {activeTab === 'articles' && (
        <div>
          <h2 className="op-ent-label mb-3">RECENT COVERAGE</h2>
          {detail.top_articles.length === 0 ? (
            <p style={{ fontSize: 12, color: 'var(--op-text-label)' }}>No recent articles found for this entity.</p>
          ) : (
            <div>
              {detail.top_articles.map((article) => (
                <div key={article.id} className="py-3" style={{ borderBottom: '1px solid var(--op-border)' }}>
                  <span className="op-ent-meta block mb-1">
                    {article.source}{article.published_at ? ` · ${timeAgo(article.published_at)}` : ''}
                  </span>
                  {article.url ? (
                    <a
                      href={article.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      style={{ fontSize: 13, fontWeight: 500, color: 'var(--op-text-primary)', textDecoration: 'none' }}
                      className="hover:underline"
                    >
                      {article.title}
                    </a>
                  ) : (
                    <span style={{ fontSize: 13, fontWeight: 500, color: 'var(--op-text-primary)' }}>{article.title}</span>
                  )}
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
              <p style={{ fontSize: 12, color: 'var(--op-text-label)' }}>No alerts configured for this entity.</p>
            </div>
          );
        }

        return (
          <div>
            {rulesForEntity.length > 0 && (
              <>
                <h2 className="op-ent-label mb-3">ALERT RULES</h2>
                <div className="mb-8">
                  <div className="op-ent-head-row" style={{ padding: '0 0 8px' }}>
                    <span className="op-ent-label" style={{ flex: 1 }}>CONDITION</span>
                    <span className="op-ent-label" style={{ width: 96, textAlign: 'right' }}>THRESHOLD</span>
                    <span className="op-ent-label" style={{ width: 128, textAlign: 'right' }}>LAST TRIGGERED</span>
                    <span className="op-ent-label" style={{ width: 90, textAlign: 'right' }}>STATUS</span>
                  </div>
                  {rulesForEntity.map((rule) => (
                    <div key={rule.id} className="flex items-center" style={{ minHeight: 44, borderBottom: '1px solid var(--op-border)' }}>
                      <span style={{ flex: 1, fontSize: 13, color: 'var(--op-text-primary)' }}>
                        {rule.condition_type.replace(/_/g, ' ')}
                      </span>
                      <span style={{ width: 96, textAlign: 'right', fontFamily: 'var(--op-font-data)', fontSize: 13, color: 'var(--op-text-data)' }}>
                        {rule.threshold_value}
                      </span>
                      <span style={{ width: 128, textAlign: 'right', fontSize: 12, color: 'var(--op-text-label)' }}>
                        {rule.last_triggered_at ? timeAgo(rule.last_triggered_at) : '—'}
                      </span>
                      <span style={{ width: 90, textAlign: 'right', fontSize: 10, letterSpacing: '0.08em', color: 'var(--op-text-label)' }}>
                        <span
                          className="op-ent-dot"
                          style={{ background: rule.is_active ? 'var(--op-positive)' : 'var(--op-text-meta)' }}
                        />
                        {rule.is_active ? 'ACTIVE' : 'PAUSED'}
                      </span>
                    </div>
                  ))}
                </div>
              </>
            )}

            {eventsForEntity.length > 0 && (
              <>
                <h2 className="op-ent-label mb-3">RECENT TRIGGERS</h2>
                <div>
                  {eventsForEntity.map((e) => (
                    <div key={e.id} className="py-3" style={{ borderBottom: '1px solid var(--op-border)' }}>
                      <p style={{ fontSize: 13, color: 'var(--op-text-primary)' }}>{e.description}</p>
                      <div className="flex items-center gap-3 mt-1">
                        <span className="op-ent-meta">{e.condition_type.replace(/_/g, ' ')}</span>
                        <span style={{ fontSize: 10, letterSpacing: '0.08em', color: 'var(--op-text-label)' }}>
                          <span className="op-ent-dot" style={{ background: 'var(--op-negative)' }} />
                          {e.severity.toUpperCase()}
                        </span>
                        <span className="op-ent-meta" style={{ fontFamily: 'var(--op-font-data)' }}>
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
