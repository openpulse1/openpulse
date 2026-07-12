'use client';

import React, { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { ThemeToggle } from '@/components/ui/ThemeToggle';

export interface LandingStats {
  articles: number;
  entities: number;
  activeShifts: number;
  municipalities: number;
}

const EMPTY_FORM = {
  name: '',
  organisation: '',
  email: '',
  role_title: '',
  intended_use: '',
};

type FormState = typeof EMPTY_FORM;

const FORM_FIELDS: Array<{
  key: keyof FormState;
  label: string;
  placeholder: string;
  required: boolean;
  multiline?: boolean;
}> = [
  { key: 'name', label: 'Full name', placeholder: 'Your name', required: true },
  { key: 'organisation', label: 'Organisation', placeholder: 'Party, NGO, or firm', required: false },
  { key: 'email', label: 'Email address', placeholder: 'you@organisation.com', required: true },
  { key: 'role_title', label: 'Role title', placeholder: 'Your role', required: false },
  { key: 'intended_use', label: 'Intended use', placeholder: 'Tell us how you plan to use OpenPulse', required: true, multiline: true },
];

function formatCount(n: number): string {
  return n.toLocaleString('en-US');
}

/* Count-up stat: IntersectionObserver + rAF, 1200ms cubic ease-out,
   immediate value under prefers-reduced-motion. */
function StatValue({ value }: { value: number }) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;

    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      el.textContent = formatCount(value);
      return;
    }

    let raf = 0;
    const io = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          io.unobserve(entry.target);
          let start: number | null = null;
          const DURATION = 1200;
          const step = (ts: number) => {
            if (start === null) start = ts;
            const t = Math.min(1, (ts - start) / DURATION);
            const eased = 1 - Math.pow(1 - t, 3);
            el.textContent = formatCount(Math.round(value * eased));
            if (t < 1) raf = requestAnimationFrame(step);
          };
          raf = requestAnimationFrame(step);
        }
      },
      { threshold: 0.4 }
    );
    io.observe(el);

    return () => {
      io.disconnect();
      cancelAnimationFrame(raf);
    };
  }, [value]);

  return (
    <div className="lp-stat-value" ref={ref}>
      0
    </div>
  );
}

/* One pass of the marquee sequence. Rendered several times per track half
   so translateX(-50%) lands exactly on the seam. */
function TickerRun({ stats }: { stats: LandingStats }) {
  const entries = [
    { num: formatCount(stats.articles), label: 'Articles' },
    { num: formatCount(stats.entities), label: 'Entities' },
    { num: formatCount(stats.activeShifts), label: 'Active Shifts' },
    { num: '9', label: 'Provinces' },
    { num: formatCount(stats.municipalities), label: 'Municipalities' },
  ];

  return (
    <>
      <span className="lp-ticker-dot">●</span>
      <span>Pipeline Live</span>
      {entries.map((entry) => (
        <React.Fragment key={entry.label}>
          <span>·</span>
          <span>
            <span className="lp-ticker-num">{entry.num}</span> {entry.label}
          </span>
        </React.Fragment>
      ))}
      <span>·</span>
    </>
  );
}

const TICKER_RUNS = ['run-a', 'run-b', 'run-c'];

/* Illustrative mock data for the marketing heatmap — deliberately static,
   not a live fetch. Same 5-level bucket scale as the dashboard heatmap. */
const HEATMAP_ROWS: Array<{ name: string; scores: number[] }> = [
  { name: 'ANC', scores: [-0.12, -0.18, -0.25, -0.08, -0.31, -0.42, -0.38] },
  { name: 'DA', scores: [0.28, 0.31, 0.24, 0.35, 0.29, 0.22, 0.33] },
  { name: 'EFF', scores: [-0.55, 0.18, -0.34, -0.62, 0.05, -0.28, -0.51] },
  { name: 'MK Party', scores: [-0.05, 0.02, 0.12, 0.18, 0.26, 0.34, 0.41] },
  { name: 'IFP', scores: [0.14, 0.08, 0.16, 0.11, 0.19, 0.15, 0.12] },
  { name: 'ActionSA', scores: [0.22, 0.18, 0.56, 0.31, 0.25, 0.19, 0.24] },
];

const HEAT_DAY_LABELS = ['-6', '-5', '-4', '-3', '-2', '-1', 'NOW'];

function heatBucket(score: number): string {
  if (score > 0.5) return ' lp-heat-sp';
  if (score > 0.1) return ' lp-heat-mp';
  if (score >= -0.1) return '';
  if (score >= -0.5) return ' lp-heat-mn';
  return ' lp-heat-sn';
}

function formatScore(score: number): string {
  return `${score >= 0 ? '+' : ''}${score.toFixed(2)}`;
}

const HOW_STEPS = [
  {
    num: '01',
    title: 'Ingest everything',
    body: '37 RSS feeds, curated Twitter/X accounts, and YouTube channels stream into one pipeline — deduplicated, classified, and scored continuously.',
  },
  {
    num: '02',
    title: 'Score every entity',
    body: 'Each article is read for every party and politician it mentions. Per-entity sentiment, with confidence attached — never a single score per story.',
  },
  {
    num: '03',
    title: 'Surface the shift',
    body: 'Narrative velocity detection flags what is accelerating before it peaks. Ask the agent for a brief on any entity, province, or storyline.',
  },
];

export default function LandingPage({ stats }: { stats: LandingStats }) {
  const [modalOpen, setModalOpen] = useState(false);
  const [formState, setFormState] = useState<FormState>(EMPTY_FORM);
  const [submitting, setSubmitting] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  useEffect(() => {
    const html = document.documentElement;
    const body = document.body;
    const prev = {
      htmlOverflow: html.style.overflow,
      htmlHeight: html.style.height,
      bodyOverflow: body.style.overflow,
      bodyHeight: body.style.height,
    };
    html.style.overflow = 'auto';
    html.style.height = 'auto';
    body.style.overflow = 'auto';
    body.style.height = 'auto';
    return () => {
      html.style.overflow = prev.htmlOverflow;
      html.style.height = prev.htmlHeight;
      body.style.overflow = prev.bodyOverflow;
      body.style.height = prev.bodyHeight;
    };
  }, []);

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!formState.name || !formState.email || !formState.intended_use) return;
    setSubmitting(true);
    setSubmitError(null);

    try {
      const response = await fetch('/api/access-requests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...formState,
          source: 'landing_page',
        }),
      });

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }

      setSubmitted(true);
      setFormState({ ...EMPTY_FORM });
    } catch {
      setSubmitError('We couldn’t submit the request. Please try again.');
    } finally {
      setSubmitting(false);
    }
  };

  const openRequestModal = () => {
    setSubmitted(false);
    setSubmitError(null);
    setModalOpen(true);
  };

  const canSubmit = Boolean(formState.name && formState.email && formState.intended_use);

  const successMessage = (
    <div className="lp-success">
      <p className="lp-success-title">Request received.</p>
      <p className="lp-success-sub">We’ll review it and respond with onboarding details.</p>
    </div>
  );

  const accessForm = (
    <form className="lp-form" onSubmit={handleSubmit}>
      {FORM_FIELDS.map((field) => (
        <div key={field.key} className="lp-field">
          <label className="lp-field-label">
            {field.label}
            {field.required && ' *'}
          </label>
          {field.multiline ? (
            <textarea
              className="lp-input"
              placeholder={field.placeholder}
              value={formState[field.key]}
              onChange={(e) =>
                setFormState((prev) => ({ ...prev, [field.key]: e.target.value }))
              }
              rows={4}
            />
          ) : (
            <input
              className="lp-input"
              type={field.key === 'email' ? 'email' : 'text'}
              placeholder={field.placeholder}
              value={formState[field.key]}
              onChange={(e) =>
                setFormState((prev) => ({ ...prev, [field.key]: e.target.value }))
              }
            />
          )}
        </div>
      ))}

      {submitError && <p className="lp-form-error">{submitError}</p>}

      <button className="lp-submit" type="submit" disabled={submitting || !canSubmit}>
        {submitting ? 'SENDING...' : 'SEND REQUEST'}
      </button>

      <p className="lp-form-note">We onboard by invitation only. Access is granted within 24 hours.</p>
    </form>
  );

  return (
    <div className="lp-root">
      <style>{`
        .lp-root {
          min-height: 100vh;
          background: var(--op-bg);
          color: var(--op-text-primary);
          font-family: var(--op-font-body);
          font-size: 14px;
        }

        .lp-topnav {
          position: fixed; top: 0; left: 0; right: 0; z-index: 100;
          height: 56px;
          display: flex; align-items: center; justify-content: space-between;
          padding: 0 var(--op-gap-lg);
          background: var(--op-bg);
          border-bottom: 1px solid var(--op-border);
        }
        .lp-brand { display: flex; align-items: baseline; gap: 10px; }
        .lp-wordmark {
          font-family: var(--op-font-display);
          font-size: 20px; font-weight: 600;
          color: var(--op-brand);
        }
        .lp-brand-tag {
          font-size: 9px; letter-spacing: 0.12em; text-transform: uppercase;
          color: var(--op-text-label);
        }
        .lp-nav-right { display: flex; align-items: center; gap: var(--op-gap-lg); }

        .lp-cta {
          display: inline-block;
          background: var(--op-brand); color: var(--op-on-brand);
          border: none; border-radius: var(--op-radius-none);
          padding: 10px 20px;
          font-family: var(--op-font-body);
          font-size: 11px; letter-spacing: 0.1em; text-transform: uppercase;
          text-decoration: none; cursor: pointer;
          transition: box-shadow var(--op-motion-base);
        }
        .lp-cta:hover { box-shadow: 0 0 16px rgba(192, 57, 43, 0.4); }
        .lp-cta-ghost {
          display: inline-block;
          background: transparent; color: var(--op-text-primary);
          border: 1px solid var(--op-border); border-radius: var(--op-radius-none);
          padding: 10px 20px;
          font-size: 11px; letter-spacing: 0.1em; text-transform: uppercase;
          text-decoration: none; cursor: pointer;
          transition: border-color var(--op-motion-fast);
        }
        .lp-cta-ghost:hover { border-color: var(--op-text-label); }

        .lp-hero {
          min-height: 100vh;
          display: flex; flex-direction: column; align-items: center; justify-content: center;
          text-align: center;
          padding: 96px var(--op-gap-lg) var(--op-gap-xl);
        }
        .lp-hero-pre {
          font-size: 11px; letter-spacing: 0.16em; text-transform: uppercase;
          color: var(--op-brand);
          margin-bottom: 20px;
        }
        .lp-hero-title {
          font-family: var(--op-font-display);
          font-size: 56px; font-weight: 600; line-height: 1.15;
          color: var(--op-text-primary);
        }
        .lp-hero-sub {
          margin-top: 20px; max-width: 400px;
          font-size: 16px; line-height: 1.6;
          color: var(--op-text-label);
        }
        .lp-hero-audience {
          margin-top: var(--op-gap-md);
          font-size: 10px; letter-spacing: 0.12em; text-transform: uppercase;
          color: var(--op-text-label);
        }
        .lp-hero-ctas { margin-top: var(--op-gap-lg); display: flex; gap: var(--op-gap-md); }

        .lp-ticker {
          height: 36px; overflow: hidden;
          background: var(--op-surface-alt);
          border-top: 1px solid var(--op-border);
          border-bottom: 1px solid var(--op-border);
          display: flex; align-items: center;
        }
        .lp-ticker-track {
          display: inline-flex; white-space: nowrap;
          animation: lp-marquee 60s linear infinite;
        }
        .lp-ticker-seq {
          display: inline-flex; align-items: center;
          font-size: 9px; letter-spacing: 0.12em; text-transform: uppercase;
          color: var(--op-text-label);
        }
        .lp-ticker-seq > span { padding: 0 14px; }
        .lp-ticker-dot { color: var(--op-brand); }
        .lp-ticker-num { font-family: var(--op-font-data); color: var(--op-text-data); }
        @keyframes lp-marquee { to { transform: translateX(-50%); } }

        .lp-stats {
          display: grid; grid-template-columns: repeat(4, 1fr);
          padding: 56px var(--op-gap-lg);
        }
        .lp-stat { text-align: center; padding: 0 var(--op-gap-lg); }
        .lp-stat + .lp-stat { border-left: 1px solid var(--op-border); }
        .lp-stat-value {
          font-family: var(--op-font-data);
          font-weight: 700; font-size: 40px;
          color: var(--op-text-data);
        }
        .lp-stat-label {
          margin-top: 6px;
          font-size: 10px; letter-spacing: 0.1em; text-transform: uppercase;
          color: var(--op-text-label);
        }

        .lp-how {
          background: var(--op-surface-alt);
          border-top: 1px solid var(--op-border);
          border-bottom: 1px solid var(--op-border);
          padding: 72px var(--op-gap-lg);
        }
        .lp-how-title {
          text-align: center;
          font-size: 10px; letter-spacing: 0.16em; text-transform: uppercase;
          font-weight: 500; color: var(--op-text-label);
        }
        .lp-how-grid {
          margin: var(--op-gap-xl) auto 0; max-width: 960px;
          display: grid; grid-template-columns: repeat(3, 1fr); gap: var(--op-gap-md);
        }
        .lp-how-card {
          background: var(--op-surface);
          border: 1px solid var(--op-border);
          border-radius: var(--op-radius-sm);
          padding: var(--op-gap-lg);
        }
        .lp-how-num { font-family: var(--op-font-data); font-size: 40px; color: var(--op-brand); }
        .lp-how-card h3 {
          margin-top: var(--op-gap-md);
          font-size: 16px; font-weight: 600;
          color: var(--op-text-primary);
        }
        .lp-how-card p {
          margin-top: 8px;
          font-size: 13px; line-height: 1.6;
          color: var(--op-text-label);
        }

        .lp-terminal {
          padding: 72px var(--op-gap-lg);
          border-bottom: 1px solid var(--op-border);
        }
        .lp-terminal-inner { max-width: 640px; margin: 0 auto; text-align: center; }
        .lp-terminal-label {
          font-size: 11px; letter-spacing: 0.16em; text-transform: uppercase;
          color: var(--op-brand);
        }
        .lp-terminal-title {
          margin-top: var(--op-gap-md);
          font-family: var(--op-font-display);
          font-size: 32px; font-weight: 600;
          color: var(--op-text-primary);
        }
        .lp-heat-panel {
          /* Heat scale hexes match docs/design/dashboard.html :root — these
             tokens are not yet in design-system.css, so they are scoped here. */
          --op-heat-strong-pos: #16A34A;
          --op-heat-mild-pos:   #14532D;
          --op-heat-mild-neg:   #450A0A;
          --op-heat-strong-neg: #C0392B;
          margin-top: var(--op-gap-lg);
          background: var(--op-surface);
          border: 1px solid var(--op-border);
          border-radius: var(--op-radius-sm);
          padding: var(--op-gap-lg);
          text-align: left;
        }
        .lp-heat-section-label {
          font-size: 10px; letter-spacing: 0.08em; text-transform: uppercase;
          color: var(--op-text-label); font-weight: 500;
        }
        .lp-heat-grid {
          margin-top: var(--op-gap-md);
          display: grid; grid-template-columns: 118px 1fr; row-gap: 3px;
        }
        .lp-heat-name {
          font-size: 11px; color: var(--op-text-label); line-height: 26px;
          padding-right: 10px;
          white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
        }
        .lp-heat-row { display: grid; grid-template-columns: repeat(7, 1fr); gap: 3px; }
        .lp-heat-cell { height: 26px; background: var(--op-surface-alt); }
        .lp-heat-cell.lp-heat-sp { background: var(--op-heat-strong-pos); }
        .lp-heat-cell.lp-heat-mp { background: var(--op-heat-mild-pos); }
        .lp-heat-cell.lp-heat-mn { background: var(--op-heat-mild-neg); }
        .lp-heat-cell.lp-heat-sn { background: var(--op-heat-strong-neg); }
        .lp-heat-days {
          grid-column: 2;
          display: grid; grid-template-columns: repeat(7, 1fr); gap: 3px;
          margin-top: 4px;
        }
        .lp-heat-days span {
          font-size: 10px; font-family: var(--op-font-data);
          color: var(--op-text-meta); text-align: center;
        }
        .lp-heat-note {
          margin-top: var(--op-gap-md);
          font-size: 10px; color: var(--op-text-label);
        }
        .lp-heat-caption {
          margin-top: var(--op-gap-md);
          font-size: 11px; color: var(--op-text-meta);
        }

        .lp-request { padding: 96px var(--op-gap-lg); }
        .lp-request-inner { max-width: 480px; margin: 0 auto; text-align: center; }
        .lp-request-title {
          font-family: var(--op-font-display);
          font-size: 44px; font-weight: 600;
          color: var(--op-text-primary);
        }
        .lp-request-sub {
          margin-top: var(--op-gap-md);
          font-size: 14px; color: var(--op-text-label);
        }

        .lp-form { margin-top: var(--op-gap-lg); text-align: left; }
        .lp-field { margin-bottom: 20px; }
        .lp-field-label {
          display: block;
          font-size: 10px; letter-spacing: 0.12em; text-transform: uppercase;
          color: var(--op-text-label);
          font-family: var(--op-font-data);
          margin-bottom: 6px;
        }
        .lp-input {
          width: 100%; box-sizing: border-box;
          background: var(--op-surface);
          border: 1px solid var(--op-border);
          border-radius: var(--op-radius-none);
          padding: 12px 14px;
          font-family: var(--op-font-body); font-size: 13px;
          color: var(--op-text-primary);
          resize: vertical;
        }
        .lp-input::placeholder { color: var(--op-text-label); }
        .lp-input:focus { outline: none; border-color: var(--op-text-label); }
        .lp-form-error { font-size: 12px; color: var(--op-negative); margin-bottom: 12px; }
        .lp-submit {
          width: 100%;
          background: var(--op-brand); color: var(--op-on-brand);
          border: none; border-radius: var(--op-radius-none);
          padding: 14px;
          font-size: 11px; letter-spacing: 0.12em; text-transform: uppercase;
          font-family: var(--op-font-data);
          cursor: pointer;
          transition: box-shadow var(--op-motion-base);
          margin-top: 8px;
        }
        .lp-submit:hover:enabled { box-shadow: 0 0 16px rgba(192, 57, 43, 0.4); }
        .lp-submit:disabled {
          background: var(--op-border); color: var(--op-text-label);
          cursor: not-allowed;
        }
        .lp-form-note {
          font-size: 11px; color: var(--op-text-meta);
          margin-top: 16px; text-align: center;
        }

        .lp-success { text-align: center; padding: 24px 0; }
        .lp-success-title {
          font-family: var(--op-font-display);
          font-size: 22px; color: var(--op-text-primary);
          margin-bottom: 8px;
        }
        .lp-success-sub { font-size: 14px; color: var(--op-text-label); }

        .lp-modal-overlay {
          position: fixed; inset: 0; z-index: 1000;
          background: rgba(0, 0, 0, 0.6);
          display: flex; align-items: center; justify-content: center;
          padding: var(--op-gap-lg);
        }
        .lp-modal {
          background: var(--op-surface);
          border: 1px solid var(--op-border);
          border-radius: var(--op-radius-none);
          padding: 40px;
          max-width: 480px; width: 100%;
          max-height: 90vh; overflow-y: auto;
        }
        .lp-modal-head {
          display: flex; justify-content: space-between; align-items: flex-start;
          margin-bottom: var(--op-gap-lg);
        }
        .lp-modal-label {
          font-size: 10px; letter-spacing: 0.15em; text-transform: uppercase;
          color: var(--op-text-label);
          font-family: var(--op-font-data);
          margin-bottom: 8px;
        }
        .lp-modal-title {
          font-family: var(--op-font-display);
          font-size: 22px; font-weight: 600;
          color: var(--op-text-primary);
          margin: 0;
        }
        .lp-modal-close {
          background: none; border: none; cursor: pointer;
          font-size: 22px; line-height: 1;
          color: var(--op-text-label);
          padding: 0 4px;
        }
        .lp-modal-close:hover { color: var(--op-text-primary); }

        .lp-footer {
          background: var(--op-surface-alt);
          border-top: 1px solid var(--op-border);
          padding: var(--op-gap-lg);
          display: flex; align-items: center; justify-content: space-between;
          gap: var(--op-gap-md);
        }
        .lp-footer-wordmark {
          font-family: var(--op-font-display);
          font-size: 15px; color: var(--op-text-primary);
        }
        .lp-footer-meta {
          font-size: 10px; letter-spacing: 0.08em; text-transform: uppercase;
          color: var(--op-text-meta);
        }
        .lp-footer-links { display: flex; align-items: center; gap: var(--op-gap-md); }

        @media (max-width: 900px) {
          .lp-hero-title { font-size: 38px; }
          .lp-stats, .lp-how-grid { grid-template-columns: 1fr; }
          .lp-stat + .lp-stat {
            border-left: none; border-top: 1px solid var(--op-border);
            padding-top: var(--op-gap-lg); margin-top: var(--op-gap-lg);
          }
          .lp-brand-tag { display: none; }
          .lp-footer { flex-direction: column; align-items: flex-start; }
        }
      `}</style>

      {/* Navigation */}
      <nav className="lp-topnav">
        <div className="lp-brand">
          <span className="lp-wordmark">OpenPulse</span>
          <span className="lp-brand-tag">Intelligence Terminal</span>
        </div>
        <div className="lp-nav-right">
          <ThemeToggle />
          <button className="lp-cta" onClick={openRequestModal}>
            Request Access
          </button>
        </div>
      </nav>

      {/* Hero */}
      <header className="lp-hero">
        <div className="lp-hero-pre">South African Political Intelligence</div>
        <h1 className="lp-hero-title">
          The Intelligence Terminal
          <br />
          for SA Politics
        </h1>
        <p className="lp-hero-sub">
          Real-time sentiment, narrative shifts, and electoral positioning across every party,
          every province, every source.
        </p>
        <p className="lp-hero-audience">
          Built for political parties, NGOs, media, and communications teams.
        </p>
        <div className="lp-hero-ctas">
          <button className="lp-cta" onClick={openRequestModal}>
            Request Access
          </button>
          <a className="lp-cta-ghost" href="https://app.openpulse.co.za">
            View Demo
          </a>
        </div>
      </header>

      {/* Live ticker */}
      <div className="lp-ticker">
        <div className="lp-ticker-track">
          <div className="lp-ticker-seq">
            {TICKER_RUNS.map((run) => (
              <TickerRun key={run} stats={stats} />
            ))}
          </div>
          <div className="lp-ticker-seq" aria-hidden="true">
            {TICKER_RUNS.map((run) => (
              <TickerRun key={run} stats={stats} />
            ))}
          </div>
        </div>
      </div>

      {/* Stats strip */}
      <section className="lp-stats">
        {[
          { value: stats.articles, label: 'Articles Indexed' },
          { value: stats.entities, label: 'Entities Tracked' },
          { value: stats.activeShifts, label: 'Active Shifts' },
          { value: stats.municipalities, label: 'Municipalities' },
        ].map((stat) => (
          <div key={stat.label} className="lp-stat">
            <StatValue value={stat.value} />
            <div className="lp-stat-label">{stat.label}</div>
          </div>
        ))}
      </section>

      {/* How it works */}
      <section className="lp-how">
        <h2 className="lp-how-title">How It Works</h2>
        <div className="lp-how-grid">
          {HOW_STEPS.map((step) => (
            <div key={step.num} className="lp-how-card">
              <div className="lp-how-num">{step.num}</div>
              <h3>{step.title}</h3>
              <p>{step.body}</p>
            </div>
          ))}
        </div>
      </section>

      {/* Product visual */}
      <section className="lp-terminal">
        <div className="lp-terminal-inner">
          <div className="lp-terminal-label">See the Terminal</div>
          <h2 className="lp-terminal-title">Entity sentiment, tracked daily</h2>
          <div className="lp-heat-panel">
            <span className="lp-heat-section-label">Entity Sentiment · 7 Days</span>
            <div className="lp-heat-grid">
              {HEATMAP_ROWS.map((row) => (
                <React.Fragment key={row.name}>
                  <div className="lp-heat-name">{row.name}</div>
                  <div className="lp-heat-row">
                    {row.scores.map((score, i) => (
                      <div
                        key={HEAT_DAY_LABELS[i]}
                        className={`lp-heat-cell${heatBucket(score)}`}
                        title={`${row.name} · ${HEAT_DAY_LABELS[i]} · ${formatScore(score)}`}
                      />
                    ))}
                  </div>
                </React.Fragment>
              ))}
              <div className="lp-heat-days">
                {HEAT_DAY_LABELS.map((label) => (
                  <span key={label}>{label}</span>
                ))}
              </div>
            </div>
            <p className="lp-heat-note">Darker cells = stronger sentiment, in either direction.</p>
          </div>
          <p className="lp-heat-caption">
            Illustrative data — inside the terminal, sentiment is scored per entity, per day,
            with confidence attached.
          </p>
        </div>
      </section>

      {/* Request access */}
      <section className="lp-request" id="request">
        <div className="lp-request-inner">
          <h2 className="lp-request-title">Request Access</h2>
          <p className="lp-request-sub">
            Currently in private testing. Request an invitation and we&rsquo;ll be in touch.
          </p>
          {submitted ? successMessage : accessForm}
        </div>
      </section>

      {/* Footer */}
      <footer className="lp-footer">
        <div>
          <div className="lp-footer-wordmark">OpenPulse</div>
          <div className="lp-footer-meta">SA Political Intelligence · app.openpulse.co.za</div>
        </div>
        <div className="lp-footer-links">
          <span className="lp-footer-meta">&copy; 2026 OpenPulse Intelligence (Pty) Ltd</span>
          <Link href="/privacy" className="lp-footer-meta" style={{ textDecoration: 'none' }}>
            Privacy Policy
          </Link>
          <Link href="/terms" className="lp-footer-meta" style={{ textDecoration: 'none' }}>
            Terms of Service
          </Link>
        </div>
      </footer>

      {/* Request Access Modal */}
      {modalOpen && (
        <div className="lp-modal-overlay" onClick={() => setModalOpen(false)}>
          <div className="lp-modal" onClick={(e) => e.stopPropagation()}>
            {submitted ? (
              successMessage
            ) : (
              <>
                <div className="lp-modal-head">
                  <div>
                    <p className="lp-modal-label">Request Access</p>
                    <h2 className="lp-modal-title">Get started with OpenPulse</h2>
                  </div>
                  <button className="lp-modal-close" onClick={() => setModalOpen(false)}>
                    &times;
                  </button>
                </div>
                {accessForm}
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
