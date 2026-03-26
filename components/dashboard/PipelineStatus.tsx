'use client';

import { useEffect, useState } from 'react';

interface StatusData {
  total_articles: number;
  last_rss_ingest_time: string | null;
  active_feed_count: number;
}

function timeAgo(dateStr: string | null): string {
  if (!dateStr) return 'NEVER';
  const ms = Date.now() - new Date(dateStr).getTime();
  const mins = Math.floor(ms / 60000);
  if (mins < 1) return 'JUST NOW';
  if (mins < 60) return `${mins}M AGO`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}H AGO`;
  return `${Math.floor(hrs / 24)}D AGO`;
}

export function PipelineStatus() {
  const [status, setStatus] = useState<StatusData | null>(null);
  const [healthy, setHealthy] = useState(true);

  useEffect(() => {
    const fetchStatus = async () => {
      try {
        const res = await fetch('/api/dashboard/status');
        if (res.ok) {
          const data = await res.json();
          setStatus(data);
          setHealthy(true);
        } else {
          setHealthy(false);
        }
      } catch {
        setHealthy(false);
      }
    };

    fetchStatus();
    const interval = setInterval(fetchStatus, 60000);
    return () => clearInterval(interval);
  }, []);

  const articles = status?.total_articles?.toLocaleString() ?? '---';
  const update = timeAgo(status?.last_rss_ingest_time ?? null);
  const feeds = status?.active_feed_count ?? 0;

  return (
    <div className="flex items-center gap-3 text-xs" style={{ fontFamily: 'var(--font-jetbrains-mono)' }}>
      <span className="text-[var(--text-secondary)]">{articles} ARTICLES</span>
      <span className="text-[var(--text-muted)]">&middot;</span>
      <span className="text-[var(--text-secondary)]">UPDATE: {update}</span>
      <span className="text-[var(--text-muted)]">&middot;</span>
      <div className="flex items-center gap-1.5">
        <span className={`w-1.5 h-1.5 rounded-full ${healthy ? 'bg-[var(--positive)]' : 'bg-[var(--negative)]'}`} />
        <span className="text-[var(--text-secondary)]">
          {healthy ? `${feeds} FEEDS` : 'ERROR'}
        </span>
      </div>
    </div>
  );
}
