'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';

interface SearchEntity {
  id: string;
  name: string;
  type: string;
}

interface SelectedEntity {
  id: string;
  name: string;
}

interface ClientInfo {
  client_id: string | null;
  name: string | null;
  plan: string;
  entity_limit: number;
}

const PLAN_LABELS: Record<string, string> = {
  tier1: 'Monitor',
  tier2: 'Intelligence',
  tier3: 'Enterprise',
  internal: 'Internal',
  trial: 'Trial',
};

export default function OnboardingPage() {
  const router = useRouter();
  const [clientInfo, setClientInfo] = useState<ClientInfo | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<SearchEntity[]>([]);
  const [selected, setSelected] = useState<SelectedEntity[]>([]);
  const [searching, setSearching] = useState(false);
  const [emailAlerts, setEmailAlerts] = useState(true);
  const [sentimentAlerts, setSentimentAlerts] = useState(true);
  const [alertEmail, setAlertEmail] = useState('');
  const [saving, setSaving] = useState(false);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    fetch('/api/dashboard/me')
      .then((r) => r.json())
      .then((data: ClientInfo) => {
        setClientInfo(data);
        setLoading(false);
      })
      .catch(() => setLoading(false));
  }, []);

  const entityLimit = clientInfo?.entity_limit ?? 8;
  const planLabel = PLAN_LABELS[clientInfo?.plan ?? 'trial'] ?? clientInfo?.plan ?? 'Trial';

  const searchEntities = async (query: string) => {
    setSearchQuery(query);
    if (query.length < 2) {
      setSearchResults([]);
      return;
    }
    setSearching(true);
    try {
      const res = await fetch(`/api/entities/search?q=${encodeURIComponent(query)}`);
      const data = await res.json();
      const results = (data.entities ?? []) as SearchEntity[];
      setSearchResults(results.filter((e) => !selected.some((s) => s.id === e.id)));
    } catch {
      setSearchResults([]);
    }
    setSearching(false);
  };

  const addEntity = (entity: SearchEntity) => {
    if (selected.length >= entityLimit) return;
    setSelected((prev) => [...prev, { id: entity.id, name: entity.name }]);
    setSearchResults((prev) => prev.filter((e) => e.id !== entity.id));
    setSearchQuery('');
  };

  const removeEntity = (id: string) => {
    setSelected((prev) => prev.filter((e) => e.id !== id));
  };

  const beginMonitoring = async () => {
    if (selected.length === 0) return;
    setSaving(true);

    try {
      // Add all selected entities to watchlist
      for (const entity of selected) {
        await fetch('/api/dashboard/watchlist/manage', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ entity_id: entity.id }),
        });
      }

      // Save alert preferences if client exists and email alerts enabled
      if (clientInfo?.client_id && emailAlerts && alertEmail && sentimentAlerts) {
        for (const entity of selected) {
          // Create a sentiment_drop alert for each entity
          const cronSecret = process.env.NEXT_PUBLIC_CRON_SECRET ?? '';
          await fetch('/api/alerts', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-cron-secret': cronSecret,
            },
            body: JSON.stringify({
              client_id: clientInfo.client_id,
              entity_id: entity.id,
              alert_name: `${entity.name} sentiment alert`,
              condition_type: 'sentiment_drop',
              threshold_value: -0.5,
              delivery_email: alertEmail,
              is_active: true,
            }),
          }).catch(() => {
            // Non-fatal — alert creation is best-effort
          });
        }
      }

      router.push('/dashboard');
    } catch {
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <div className="max-w-xl mx-auto pt-20">
        <div className="space-y-3">
          <div className="skeleton-line w-1/2" />
          <div className="skeleton-line w-1/3" />
        </div>
      </div>
    );
  }

  return (
    <div className="max-w-xl mx-auto pt-12">
      <h1 className="font-display text-3xl font-bold text-[var(--ink)]">
        Welcome to OpenPulse Intelligence
      </h1>
      <p className="text-sm text-[var(--ink-secondary)] mt-2 mb-8">
        Your plan: <span className="font-medium text-[var(--ink)]">{planLabel}</span> — {entityLimit} entities
      </p>

      <hr className="border-[var(--border)] mb-8" />

      {/* Entity Selection */}
      <h2 className="label-caps mb-4">SELECT YOUR ENTITIES</h2>

      <div className="relative mb-4">
        <input
          type="text"
          value={searchQuery}
          onChange={(e) => searchEntities(e.target.value)}
          placeholder="Search political parties, companies, people..."
          className="w-full bg-transparent border border-[var(--border-strong)] px-4 py-2.5 text-sm text-[var(--ink)] placeholder:text-[var(--ink-muted)] focus:outline-none focus:border-[var(--accent)]"
        />
        {searchResults.length > 0 && (
          <div className="absolute top-full left-0 right-0 bg-[var(--bg-surface)] border border-[var(--border)] shadow-md z-10 mt-1">
            {searchResults.map((entity) => (
              <button
                key={entity.id}
                onClick={() => addEntity(entity)}
                disabled={selected.length >= entityLimit}
                className="w-full text-left px-4 py-2.5 text-sm hover:bg-[var(--bg-elevated)] transition-colors flex items-center justify-between disabled:opacity-40"
              >
                <span className="text-[var(--ink)]">{entity.name}</span>
                <span className="label-caps text-[0.5625rem]">{entity.type.replace(/_/g, ' ')}</span>
              </button>
            ))}
          </div>
        )}
        {searching && <span className="absolute right-3 top-3 text-xs text-[var(--ink-muted)]">...</span>}
      </div>

      <p className="text-sm text-[var(--ink-muted)] mb-3">
        {selected.length} of {entityLimit} entities selected
      </p>

      {selected.length > 0 && (
        <div className="flex flex-wrap gap-2 mb-8">
          {selected.map((entity) => (
            <span
              key={entity.id}
              className="inline-flex items-center gap-2 border border-[var(--border)] px-3 py-1.5 text-sm text-[var(--ink)]"
              style={{ borderRadius: '2px' }}
            >
              {entity.name}
              <button
                onClick={() => removeEntity(entity.id)}
                className="text-[var(--ink-muted)] hover:text-[var(--accent)] transition-colors"
              >
                ×
              </button>
            </span>
          ))}
        </div>
      )}

      {selected.length === 0 && (
        <p className="text-sm text-[var(--ink-muted)] mb-8">
          Search above to add entities to your watchlist.
        </p>
      )}

      <hr className="border-[var(--border)] mb-8" />

      {/* Alert Configuration */}
      <h2 className="label-caps mb-4">CONFIGURE ALERTS</h2>

      <div className="space-y-4 mb-8">
        <div className="flex items-center justify-between py-2">
          <span className="text-sm text-[var(--ink)]">Email alerts</span>
          <button
            onClick={() => setEmailAlerts(!emailAlerts)}
            className={`relative inline-flex h-5 w-9 items-center transition-colors duration-200 cursor-pointer ${
              emailAlerts ? 'bg-[var(--positive)]' : 'bg-[var(--ink-muted)]'
            }`}
            style={{ borderRadius: '2px' }}
            role="switch"
            aria-checked={emailAlerts}
          >
            <span
              className={`inline-block h-3.5 w-3.5 bg-white transition-transform duration-200 ${
                emailAlerts ? 'translate-x-[18px]' : 'translate-x-[3px]'
              }`}
              style={{ borderRadius: '1px' }}
            />
          </button>
        </div>

        {emailAlerts && (
          <div>
            <input
              type="email"
              value={alertEmail}
              onChange={(e) => setAlertEmail(e.target.value)}
              placeholder="your@email.com"
              className="w-full bg-transparent border border-[var(--border-strong)] px-4 py-2.5 text-sm text-[var(--ink)] placeholder:text-[var(--ink-muted)] focus:outline-none focus:border-[var(--accent)]"
            />
          </div>
        )}

        <div className="flex items-center justify-between py-2">
          <span className="text-sm text-[var(--ink)]">Alert me when sentiment changes significantly</span>
          <button
            onClick={() => setSentimentAlerts(!sentimentAlerts)}
            className={`relative inline-flex h-5 w-9 items-center transition-colors duration-200 cursor-pointer ${
              sentimentAlerts ? 'bg-[var(--positive)]' : 'bg-[var(--ink-muted)]'
            }`}
            style={{ borderRadius: '2px' }}
            role="switch"
            aria-checked={sentimentAlerts}
          >
            <span
              className={`inline-block h-3.5 w-3.5 bg-white transition-transform duration-200 ${
                sentimentAlerts ? 'translate-x-[18px]' : 'translate-x-[3px]'
              }`}
              style={{ borderRadius: '1px' }}
            />
          </button>
        </div>
      </div>

      <hr className="border-[var(--border)] mb-8" />

      {/* Begin */}
      <button
        onClick={beginMonitoring}
        disabled={selected.length === 0 || saving}
        className="w-full py-3 bg-[var(--accent)] text-white text-sm font-medium tracking-[0.1em] hover:bg-[var(--accent-dark)] transition-colors disabled:opacity-40"
      >
        {saving ? 'SAVING...' : 'BEGIN MONITORING'}
      </button>
    </div>
  );
}
