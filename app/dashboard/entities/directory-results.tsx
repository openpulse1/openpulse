'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';

interface DirectoryRecord {
  identityKey: string;
  name: string;
  sourceUrl: string;
  observedAt: string;
  sourceRecord: string;
}

function directoryQuestion(name: string) {
  const question = `What does the official directory record say about ${name}? Cite its source and observation date.`;
  return '/dashboard/agent?prompt=' + encodeURIComponent(question);
}

/** Only the server's source-verified projection reaches this component. */
export function DirectoryResults({ query }: { query: string }) {
  const [result, setResult] = useState<{ query: string; records: DirectoryRecord[] } | null>(null);
  const search = query.trim();
  useEffect(() => {
    if (search.length < 3) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const response = await fetch(`/api/entities/discovery?mode=directory&q=${encodeURIComponent(search)}`, { signal: controller.signal });
        if (!response.ok) return;
        const records: DirectoryRecord[] = await response.json();
        if (!controller.signal.aborted && Array.isArray(records)) setResult({ query: search, records });
      } catch { /* Existing entity search remains available when the directory is unavailable. */ }
    }, 250);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [search]);
  if (result?.query !== search || !result.records.length) return null;
  return (
    <section aria-label="Official directory records" className="mt-4">
      <h2 className="op-ent-label">Official directory records</h2>
      {result.records.map(record => (
        <div key={record.identityKey} className="op-ent-signal-row">
          <div className="min-w-0 flex-1">
            <p style={{ fontSize: 13, fontWeight: 500, color: 'var(--op-text-primary)' }}>{record.name}</p>
            <p className="op-ent-meta mt-1">
              Directory checked {new Date(record.observedAt).toLocaleDateString('en-ZA', { timeZone: 'Africa/Johannesburg' })}
            </p>
            <details className="mt-2" style={{ fontSize: 12, color: 'var(--op-text-label)' }}>
              <summary>View source record</summary>
              <p style={{ whiteSpace: 'pre-wrap', marginTop: 8 }}>{record.sourceRecord}</p>
              <a href={record.sourceUrl} target="_blank" rel="noopener noreferrer" className="op-ent-ask">Open official source ↗</a>
            </details>
          </div>
          <Link className="op-ent-ask shrink-0 pt-1"
            href={directoryQuestion(record.name)}>
            Ask PULSE →
          </Link>
        </div>
      ))}
    </section>
  );
}
