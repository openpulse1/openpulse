'use client';

import { useEffect, useState } from 'react';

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
  email?: string | null;
  plan: string;
  entity_limit: number;
}

interface AccessRequestForm {
  name: string;
  email: string;
  organisation: string;
  role_title: string;
  intended_use: string;
}

const PLAN_LABELS: Record<string, string> = {
  tier1: 'Monitor',
  tier2: 'Intelligence',
  tier3: 'Enterprise',
  internal: 'Internal',
  trial: 'Trial',
};

export default function OnboardingPage() {
  const [clientInfo, setClientInfo] = useState<ClientInfo | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<SearchEntity[]>([]);
  const [selected, setSelected] = useState<SelectedEntity[]>([]);
  const [searching, setSearching] = useState(false);
  const [saving, setSaving] = useState(false);
  const [loading, setLoading] = useState(true);
  const [submitted, setSubmitted] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [requestForm, setRequestForm] = useState<AccessRequestForm>({
    name: '',
    email: '',
    organisation: '',
    role_title: '',
    intended_use: '',
  });

  useEffect(() => {
    fetch('/api/dashboard/me')
      .then((r) => r.json())
      .then((data: ClientInfo) => {
        setClientInfo(data);
        setRequestForm((prev) => ({
          ...prev,
          name: prev.name || data.name || '',
          email: prev.email || data.email || '',
          organisation: prev.organisation || data.name || '',
        }));
        setLoading(false);
      })
      .catch(() => setLoading(false));
  }, []);

  const entityLimit = clientInfo?.entity_limit ?? 8;
  const planLabel = PLAN_LABELS[clientInfo?.plan ?? 'trial'] ?? clientInfo?.plan ?? 'Trial';
  const requestDisabled =
    saving ||
    !requestForm.name.trim() ||
    !requestForm.email.trim() ||
    !requestForm.intended_use.trim();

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

  const submitAccessRequest = async () => {
    if (requestDisabled) return;
    setSaving(true);
    setSubmitError(null);

    const entityContext = selected.length
      ? `\n\nEntities of interest: ${selected.map((entity) => entity.name).join(', ')}`
      : '';
    const intendedUse = `${requestForm.intended_use.trim()}${entityContext}`.slice(0, 1000);

    try {
      const response = await fetch('/api/access-requests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: requestForm.name,
          email: requestForm.email,
          organisation: requestForm.organisation,
          role_title: requestForm.role_title,
          intended_use: intendedUse,
          source: 'dashboard_onboarding',
        }),
      });

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }

      setSubmitted(true);
    } catch {
      setSubmitError('We couldn’t submit the request. Please try again.');
    } finally {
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
          Search above to add entities to your request.
        </p>
      )}

      <hr className="border-[var(--border)] mb-8" />

      <h2 className="label-caps mb-4">REQUEST ACCESS</h2>

      <div className="space-y-4 mb-8">
        <input
          type="text"
          value={requestForm.name}
          onChange={(e) => setRequestForm((prev) => ({ ...prev, name: e.target.value }))}
          placeholder="Full name"
          className="w-full bg-transparent border border-[var(--border-strong)] px-4 py-2.5 text-sm text-[var(--ink)] placeholder:text-[var(--ink-muted)] focus:outline-none focus:border-[var(--accent)]"
        />
        <input
          type="email"
          value={requestForm.email}
          onChange={(e) => setRequestForm((prev) => ({ ...prev, email: e.target.value }))}
          placeholder="Email address"
          className="w-full bg-transparent border border-[var(--border-strong)] px-4 py-2.5 text-sm text-[var(--ink)] placeholder:text-[var(--ink-muted)] focus:outline-none focus:border-[var(--accent)]"
        />
        <input
          type="text"
          value={requestForm.organisation}
          onChange={(e) => setRequestForm((prev) => ({ ...prev, organisation: e.target.value }))}
          placeholder="Organisation"
          className="w-full bg-transparent border border-[var(--border-strong)] px-4 py-2.5 text-sm text-[var(--ink)] placeholder:text-[var(--ink-muted)] focus:outline-none focus:border-[var(--accent)]"
        />
        <input
          type="text"
          value={requestForm.role_title}
          onChange={(e) => setRequestForm((prev) => ({ ...prev, role_title: e.target.value }))}
          placeholder="Role title"
          className="w-full bg-transparent border border-[var(--border-strong)] px-4 py-2.5 text-sm text-[var(--ink)] placeholder:text-[var(--ink-muted)] focus:outline-none focus:border-[var(--accent)]"
        />
        <textarea
          value={requestForm.intended_use}
          onChange={(e) => setRequestForm((prev) => ({ ...prev, intended_use: e.target.value }))}
          placeholder="How do you intend to use OpenPulse?"
          rows={5}
          className="w-full bg-transparent border border-[var(--border-strong)] px-4 py-2.5 text-sm text-[var(--ink)] placeholder:text-[var(--ink-muted)] focus:outline-none focus:border-[var(--accent)] resize-y"
        />
      </div>

      {submitted && (
        <p className="text-sm text-[var(--positive)] mb-4">
          Request received. We’ll review it and respond with onboarding details.
        </p>
      )}

      {submitError && (
        <p className="text-sm text-[var(--negative)] mb-4">
          {submitError}
        </p>
      )}

      <button
        onClick={submitAccessRequest}
        disabled={requestDisabled}
        className="w-full py-3 bg-[var(--accent)] text-white text-sm font-medium tracking-[0.1em] hover:bg-[var(--accent-dark)] transition-colors disabled:opacity-40"
      >
        {saving ? 'SENDING...' : 'SUBMIT REQUEST'}
      </button>
    </div>
  );
}
