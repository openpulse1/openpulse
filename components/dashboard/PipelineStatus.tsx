'use client';

import { useEffect, useState } from 'react';

interface StatusData {
  total_articles: number;
  active_feed_count: number;
  last_rss_ingest_time: string | null;
}

export function PipelineStatus() {
  const [status, setStatus] = useState<StatusData | null>(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    const fetchStatus = async () => {
      try {
        const res = await fetch('/api/dashboard/status');
        if (res.ok) {
          setStatus(await res.json());
          setError(false);
        } else {
          setError(true);
        }
      } catch {
        setError(true);
      }
    };

    fetchStatus();
    const interval = setInterval(fetchStatus, 60_000);
    return () => clearInterval(interval);
  }, []);

  const isHealthy = status && !error;

  return (
    <div className="flex items-center gap-2">
      <span
        className={`w-1.5 h-1.5 rounded-full animate-pulse-dot ${
          isHealthy ? 'bg-[var(--positive)]' : 'bg-[var(--accent)]'
        }`}
      />
      <span className="label-caps">
        {isHealthy ? 'PIPELINE LIVE' : 'PIPELINE DEGRADED'}
      </span>
      <span className="label-caps hidden md:inline text-[var(--ink-muted)]">
        · SA POLITICAL INTELLIGENCE
      </span>
    </div>
  );
}
