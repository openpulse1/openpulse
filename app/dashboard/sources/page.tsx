'use client';

import { useEffect, useState } from 'react';

interface SourceFeed {
  id: string;
  name: string;
  url: string;
  type: string;
  credibility_tier: number;
  political_lean: number;
  source_weight: number;
  is_active: boolean;
  error_count: number;
  status: string;
}

interface YouTubeChannel {
  handle: string;
  name: string;
  tier: number;
}

function credibilityLabel(tier: number): string {
  if (tier === 1) return 'TIER 1';
  if (tier === 2) return 'TIER 2';
  return 'TIER 3';
}

function credibilityColor(tier: number): string {
  if (tier === 1) return 'var(--positive)';
  if (tier === 2) return 'var(--ink-secondary)';
  return 'var(--ink-muted)';
}

function leanLabel(lean: number): string {
  if (lean <= -0.15) return 'LEFT';
  if (lean >= 0.15) return 'RIGHT';
  return 'CENTRE';
}

function statusColor(status: string): string {
  if (status === 'active') return 'var(--positive)';
  if (status === 'circuit_breaker') return 'var(--negative)';
  return 'var(--ink-muted)';
}

function statusLabel(status: string): string {
  if (status === 'active') return 'ACTIVE';
  if (status === 'circuit_breaker') return 'CIRCUIT BREAKER';
  return 'PAUSED';
}

export default function SourcesPage() {
  const [sources, setSources] = useState<SourceFeed[]>([]);
  const [youtubeChannels, setYoutubeChannels] = useState<YouTubeChannel[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);

  const loadData = () => {
    setLoading(true);
    setError(false);
    fetch('/api/dashboard/sources')
      .then((r) => r.json())
      .then((data) => {
        setSources(data.sources ?? []);
        setYoutubeChannels(data.youtube_channels ?? []);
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

  const activeCount = sources.filter((s) => s.status === 'active').length;
  const circuitBreakerCount = sources.filter((s) => s.status === 'circuit_breaker').length;

  return (
    <div style={{ height: 'calc(100vh - 64px)', overflowY: 'auto' }} className="panel-scroll pr-4">
    <div>
      <h1 className="font-display text-2xl font-semibold text-[var(--ink)] mb-1">Sources</h1>
      <p className="text-sm text-[var(--ink-muted)] mb-6">Intelligence feed sources and pipeline status</p>

      {!loading && !error && (sources.length > 0 || youtubeChannels.length > 0) && (
        <div className="flex items-center gap-6 mb-6">
          <div>
            <span className="font-mono text-2xl font-medium text-[var(--ink)]">{sources.length + youtubeChannels.length + 1}</span>
            <span className="label-caps ml-2">TOTAL SOURCES</span>
          </div>
          <div>
            <span className="font-mono text-2xl font-medium text-[var(--ink)]">{sources.length}</span>
            <span className="label-caps ml-2">RSS</span>
          </div>
          <div>
            <span className="font-mono text-2xl font-medium text-[var(--ink)]">{youtubeChannels.length}</span>
            <span className="label-caps ml-2">YOUTUBE</span>
          </div>
          <div>
            <span className="font-mono text-2xl font-medium" style={{ color: 'var(--positive)' }}>{activeCount}</span>
            <span className="label-caps ml-2">ACTIVE</span>
          </div>
          {circuitBreakerCount > 0 && (
            <div>
              <span className="font-mono text-2xl font-medium" style={{ color: 'var(--negative)' }}>{circuitBreakerCount}</span>
              <span className="label-caps ml-2">CIRCUIT BREAKER</span>
            </div>
          )}
        </div>
      )}

      <hr className="border-[var(--border)] mb-6" />

      <h2 className="label-caps mb-4">RSS FEEDS</h2>

      {error ? (
        <button onClick={loadData} className="text-sm text-[var(--accent)] hover:underline">
          Failed to load — click to retry
        </button>
      ) : loading ? (
        <div className="space-y-3">
          {[1, 2, 3, 4, 5].map((i) => <div key={i} className="skeleton-line w-full" />)}
        </div>
      ) : sources.length === 0 ? (
        <p className="text-sm text-[var(--ink-muted)]">No RSS feeds configured.</p>
      ) : (
        <div>
          <div className="flex items-center border-b border-[var(--border-strong)] pb-2">
            <span className="label-caps flex-1">SOURCE</span>
            <span className="label-caps w-20 text-right">CREDIBILITY</span>
            <span className="label-caps w-20 text-right">LEAN</span>
            <span className="label-caps w-16 text-right">WEIGHT</span>
            <span className="label-caps w-28 text-right">STATUS</span>
          </div>
          {sources.map((source) => (
            <div key={source.id} className="flex items-center py-2.5 border-b border-[var(--border)]">
              <span className="text-sm font-medium text-[var(--ink)] flex-1 truncate">{source.name}</span>
              <span className="w-20 text-right">
                <span
                  className="label-caps text-[0.5625rem]"
                  style={{ color: credibilityColor(source.credibility_tier) }}
                >
                  {credibilityLabel(source.credibility_tier)}
                </span>
              </span>
              <span className="font-mono text-sm text-[var(--ink-secondary)] w-20 text-right">
                {source.political_lean > 0 ? '+' : ''}{source.political_lean.toFixed(2)}
              </span>
              <span className="font-mono text-sm text-[var(--ink-secondary)] w-16 text-right">
                {source.source_weight.toFixed(2)}
              </span>
              <span className="w-28 text-right">
                <span
                  className="label-caps text-[0.5625rem]"
                  style={{ color: statusColor(source.status) }}
                >
                  {statusLabel(source.status)}
                </span>
              </span>
            </div>
          ))}
        </div>
      )}

      <hr className="border-[var(--border)] my-8" />

      <h2 className="label-caps mb-4">YOUTUBE CHANNELS ({youtubeChannels.length})</h2>
      {youtubeChannels.length > 0 && (
        <div>
          <div className="flex items-center border-b border-[var(--border-strong)] pb-2">
            <span className="label-caps flex-1">CHANNEL</span>
            <span className="label-caps w-36 text-right">HANDLE</span>
            <span className="label-caps w-20 text-right">TIER</span>
          </div>
          {youtubeChannels.map((ch) => (
            <div key={ch.handle} className="flex items-center py-2.5 border-b border-[var(--border)]">
              <span className="text-sm font-medium text-[var(--ink)] flex-1">{ch.name}</span>
              <span className="font-mono text-sm text-[var(--ink-muted)] w-36 text-right truncate">{ch.handle}</span>
              <span className="w-20 text-right">
                <span
                  className="label-caps text-[0.5625rem]"
                  style={{ color: credibilityColor(ch.tier) }}
                >
                  {credibilityLabel(ch.tier)}
                </span>
              </span>
            </div>
          ))}
        </div>
      )}

      <hr className="border-[var(--border)] my-8" />

      <h2 className="label-caps mb-4">SOCIAL MEDIA</h2>
      <div>
        <div className="flex items-center py-2.5 border-b border-[var(--border)]">
          <span className="text-sm font-medium text-[var(--ink)] flex-1">Bluesky Firehose</span>
          <span className="label-caps text-[0.5625rem] text-[var(--ink-muted)] w-20 text-right">STREAM</span>
          <span className="label-caps text-[0.5625rem] w-28 text-right" style={{ color: 'var(--positive)' }}>ACTIVE</span>
        </div>
      </div>
    </div>
    </div>
  );
}
