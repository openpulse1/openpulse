'use client';

import React, { useState, useEffect } from 'react';
import Link from 'next/link';

export default function LandingPage() {
  const [isDark, setIsDark] = useState(false);
  const [modalOpen, setModalOpen] = React.useState(false);
  const [formState, setFormState] = React.useState({
    name: '',
    organisation: '',
    email: '',
    role_title: '',
    intended_use: '',
  });
  const [submitting, setSubmitting] = React.useState(false);
  const [submitted, setSubmitted] = React.useState(false);
  const [submitError, setSubmitError] = React.useState<string | null>(null);

  useEffect(() => {
    const isDarkMode = document.documentElement.classList.contains('light') === false
      && document.documentElement.classList.contains('dark') === true;
    setIsDark(isDarkMode);
  }, []);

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

  const toggleTheme = () => {
    if (isDark) {
      document.documentElement.classList.remove('dark');
      document.documentElement.classList.add('light');
      setIsDark(false);
    } else {
      document.documentElement.classList.remove('light');
      document.documentElement.classList.add('dark');
      setIsDark(true);
    }
  };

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
      setFormState({
        name: '',
        organisation: '',
        email: '',
        role_title: '',
        intended_use: '',
      });
    } catch {
      setSubmitError('We couldn’t submit the request. Please try again.');
    } finally {
      setSubmitting(false);
    }
  };

  const requestAccessStyle: React.CSSProperties = {
    display: 'inline-block',
    background: 'var(--accent)',
    color: '#FAFAF8',
    padding: '6px 14px',
    fontSize: '13px',
    letterSpacing: '0.08em',
    textTransform: 'uppercase',
    textDecoration: 'none',
    border: 'none',
    cursor: 'pointer',
    transition: 'background 0.2s ease, transform 0.1s ease',
    borderRadius: '2px',
    fontFamily: 'inherit',
  };

  const handleBtnEnter = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.currentTarget.style.background = 'var(--accent-dark, #9E2A13)';
    e.currentTarget.style.transform = 'translateY(-1px)';
  };
  const handleBtnLeave = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.currentTarget.style.background = 'var(--accent)';
    e.currentTarget.style.transform = 'translateY(0)';
  };

  const openRequestModal = () => {
    setSubmitted(false);
    setSubmitError(null);
    setModalOpen(true);
  };

  return (
    <div className="min-h-screen bg-[var(--bg-base)] text-[var(--ink)]">
      <style>{`
        @keyframes pulse {
          0%, 100% { opacity: 1; box-shadow: 0 0 0 0 rgba(16,185,129,0.4); }
          50% { opacity: 0.8; box-shadow: 0 0 0 6px rgba(16,185,129,0); }
        }
        @keyframes fadeUp {
          from { opacity: 0; transform: translateY(24px); }
          to { opacity: 1; transform: translateY(0); }
        }
        .fade-up {
          animation: fadeUp 0.6s ease forwards;
          opacity: 0;
        }
        .fade-up-1 { animation-delay: 0.1s; }
        .fade-up-2 { animation-delay: 0.25s; }
        .fade-up-3 { animation-delay: 0.4s; }
        .fade-up-4 { animation-delay: 0.55s; }
        @media (max-width: 768px) {
          .marketing-nav-links { display: none !important; }
          .hero-headline { font-size: 2.2rem !important; line-height: 1.15 !important; }
          .hero-sub { font-size: 1rem !important; }
          .hero-ctas { flex-direction: column !important; align-items: flex-start !important; gap: 12px !important; }
          .hero-cta-primary { width: 100% !important; text-align: center !important; }
          .marketing-container { padding: 0 20px !important; }
          .features-grid { grid-template-columns: 1fr !important; }
          .pipeline-bar { flex-wrap: wrap !important; gap: 16px !important; }
          .pricing-overflow { overflow-x: auto !important; -webkit-overflow-scrolling: touch !important; }
          .pricing-table { min-width: 560px !important; }
        }
      `}</style>

      {/* Navigation */}
      <nav className="border-b border-[var(--border)] px-8 py-4 flex items-center justify-between max-w-6xl mx-auto marketing-container">
        <Link href="/" style={{ textDecoration: 'none' }}>
          <span style={{
            fontFamily: 'var(--font-display, "Playfair Display", serif)',
            fontSize: '18px',
            fontWeight: 700,
            color: 'var(--accent)',
            letterSpacing: '-0.01em',
            cursor: 'pointer',
          }}>
            OPENPULSE
          </span>
        </Link>
        <div className="flex items-center gap-8 marketing-nav-links">
          <a href="#features" className="text-sm text-[var(--ink-secondary)] hover:text-[var(--ink)] transition-colors">
            Features
          </a>
          <a href="#pricing" className="text-sm text-[var(--ink-secondary)] hover:text-[var(--ink)] transition-colors">
            Pricing
          </a>
          <a href="#contact" className="text-sm text-[var(--ink-secondary)] hover:text-[var(--ink)] transition-colors">
            Contact
          </a>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
          <button
            onClick={toggleTheme}
            style={{
              background: 'none',
              border: '1px solid var(--border)',
              padding: '5px 12px',
              cursor: 'pointer',
              fontSize: '11px',
              letterSpacing: '0.12em',
              color: 'var(--ink-secondary)',
              fontFamily: 'var(--font-mono, "IBM Plex Mono", monospace)',
              transition: 'all 0.15s ease',
            }}
            onMouseEnter={e => {
              e.currentTarget.style.borderColor = 'var(--accent)';
              e.currentTarget.style.color = 'var(--accent)';
              document.documentElement.classList.toggle('dark');
              document.documentElement.classList.toggle('light');
            }}
            onMouseLeave={e => {
              e.currentTarget.style.borderColor = 'var(--border)';
              e.currentTarget.style.color = 'var(--ink-secondary)';
              document.documentElement.classList.toggle('dark');
              document.documentElement.classList.toggle('light');
            }}
          >
            {isDark ? 'LIGHT' : 'DARK'}
          </button>
          <button
            onClick={openRequestModal}
            style={requestAccessStyle}
            onMouseEnter={handleBtnEnter}
            onMouseLeave={handleBtnLeave}
          >
            Request Access
          </button>
        </div>
      </nav>

      {/* Hero */}
      <section className="max-w-3xl mx-auto px-8 pt-24 pb-20 marketing-container">
        <h1
          className="hero-headline fade-up fade-up-1"
          style={{
            fontFamily: 'var(--font-display, "Playfair Display", serif)',
            fontSize: '2.75rem',
            lineHeight: 1.15,
            fontWeight: 700,
            color: 'var(--ink)',
          }}
        >
          Early Signals.
          <span className="block mt-1">Structured Intelligence.</span>
        </h1>
        <p
          className="hero-sub fade-up fade-up-2"
          style={{
            fontSize: '1.125rem',
            color: 'var(--ink-secondary)',
            marginTop: '2rem',
            lineHeight: 1.7,
            maxWidth: '36rem',
          }}
        >
          Every 30 minutes, OpenPulse processes thousands of news
          articles, social posts, and government communications &mdash;
          scoring sentiment, detecting narrative shifts, and surfacing
          risk before it reaches your desk.
        </p>
        <div className="hero-ctas fade-up fade-up-3" style={{ display: 'flex', alignItems: 'center', gap: '24px', marginTop: '2.5rem' }}>
          <button
            onClick={openRequestModal}
            className="hero-cta-primary"
            style={requestAccessStyle}
            onMouseEnter={handleBtnEnter}
            onMouseLeave={handleBtnLeave}
          >
            REQUEST ACCESS &rarr;
          </button>
          <a href="#features" style={{
            color: 'var(--ink-secondary)',
            fontSize: '14px',
            textDecoration: 'none',
            borderBottom: '1px solid var(--border)',
            paddingBottom: '2px',
          }}>
            See how it works &rarr;
          </a>
        </div>
      </section>

      {/* Pipeline live bar */}
      <div style={{
        borderTop: '1px solid var(--border)',
        borderBottom: '1px solid var(--border)',
        padding: '16px 0',
        margin: '0',
        background: 'var(--bg-elevated, var(--bg-surface))',
        overflow: 'hidden',
      }}>
        <div className="pipeline-bar fade-up fade-up-4" style={{
          maxWidth: '1200px',
          margin: '0 auto',
          padding: '0 32px',
          display: 'flex',
          alignItems: 'center',
          gap: '40px',
          flexWrap: 'wrap',
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <span style={{
              width: '8px',
              height: '8px',
              borderRadius: '50%',
              background: '#10B981',
              display: 'inline-block',
              animation: 'pulse 2s infinite',
            }} />
            <span style={{
              fontSize: '11px',
              letterSpacing: '0.15em',
              textTransform: 'uppercase' as const,
              color: 'var(--ink-muted, #8A8580)',
              fontFamily: 'var(--font-mono, "IBM Plex Mono", monospace)',
            }}>
              PIPELINE LIVE
            </span>
          </div>
          {[
            ['10,000+', 'ARTICLES ANALYSED'],
            ['126', 'ENTITIES TRACKED'],
            ['29', 'VIDEO CHANNELS'],
            ['Every 30 min', 'PIPELINE RUNS'],
          ].map(([num, label]) => (
            <div key={label} style={{ display: 'flex', alignItems: 'baseline', gap: '6px' }}>
              <span style={{
                fontFamily: 'var(--font-mono, "IBM Plex Mono", monospace)',
                fontSize: '16px',
                fontWeight: 500,
                color: 'var(--ink)',
              }}>{num}</span>
              <span style={{
                fontSize: '10px',
                letterSpacing: '0.12em',
                textTransform: 'uppercase' as const,
                color: 'var(--ink-muted, #8A8580)',
              }}>{label}</span>
            </div>
          ))}
        </div>
      </div>

      {/* How it works */}
      <section style={{
        padding: '80px 0',
        borderBottom: '1px solid var(--border)',
      }}>
        <div className="marketing-container" style={{
          maxWidth: '1200px',
          margin: '0 auto',
          padding: '0 32px',
        }}>
          <p style={{
            fontSize: '11px',
            letterSpacing: '0.15em',
            textTransform: 'uppercase' as const,
            color: 'var(--ink-muted)',
            marginBottom: '40px',
            fontFamily: 'var(--font-mono, "IBM Plex Mono", monospace)',
          }}>HOW IT WORKS</p>
          <div style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(3, 1fr)',
            gap: '48px',
          }} className="features-grid">
            {[
              {
                num: '01',
                title: 'Select your entities',
                body: 'Choose the political parties, politicians, organisations, and issues that matter to your work. OpenPulse monitors up to 126 entities across the SA political landscape.'
              },
              {
                num: '02',
                title: 'Pipeline runs continuously',
                body: 'Every 30 minutes, thousands of articles, social posts, and government communications are classified, scored for sentiment, and tagged for narrative shifts.'
              },
              {
                num: '03',
                title: 'Intelligence reaches you',
                body: 'Alerts fire when thresholds are crossed. Your Monday morning brief arrives automatically. Your AI analyst answers questions from live data, any time.'
              },
            ].map(step => (
              <div key={step.num} style={{ borderTop: '2px solid var(--accent)', paddingTop: '24px' }}>
                <span style={{
                  fontFamily: 'var(--font-mono, "IBM Plex Mono", monospace)',
                  fontSize: '12px',
                  color: 'var(--accent)',
                  letterSpacing: '0.1em',
                  display: 'block',
                  marginBottom: '12px',
                }}>{step.num}</span>
                <h3 style={{
                  fontFamily: 'var(--font-display, "Playfair Display", serif)',
                  fontSize: '20px',
                  fontWeight: 600,
                  color: 'var(--ink)',
                  marginBottom: '12px',
                }}>{step.title}</h3>
                <p style={{
                  fontSize: '14px',
                  lineHeight: 1.7,
                  color: 'var(--ink-secondary)',
                }}>{step.body}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* Features */}
      <section id="features" className="max-w-6xl mx-auto px-8 py-20 marketing-container">
        <div className="grid grid-cols-3 gap-12 features-grid">
          <div>
            <h3 className="label-caps text-[var(--ink)] mb-3">MEDIA INTELLIGENCE</h3>
            <p className="text-sm text-[var(--ink-secondary)] leading-relaxed">
              Track sentiment across SA news, social media, and government
              sources in real time. Entity-level scoring with confidence
              metrics and source credibility tiers.
            </p>
          </div>
          <div>
            <h3 className="label-caps text-[var(--ink)] mb-3">INTELLIGENCE AGENT</h3>
            <p className="text-sm text-[var(--ink-secondary)] leading-relaxed">
              Ask questions in plain English. Receive analyst-grade answers
              from live data, informed by 15 party manifestos and SA political
              history.
            </p>
          </div>
          <div>
            <h3 className="label-caps text-[var(--ink)] mb-3">LGE 2026 TRACKING</h3>
            <p className="text-sm text-[var(--ink-secondary)] leading-relaxed">
              Province-level sentiment analysis and party tracking ahead of
              South Africa&#39;s most contested local government elections.
            </p>
          </div>
        </div>
      </section>

      {/* Testimonial */}
      <section style={{
        padding: '80px 0',
        borderBottom: '1px solid var(--border)',
        background: 'var(--bg-elevated, var(--bg-surface))',
      }}>
        <div style={{
          maxWidth: '700px',
          margin: '0 auto',
          padding: '0 32px',
          textAlign: 'center' as const,
        }}>
          <blockquote style={{
            fontFamily: 'var(--font-display, "Playfair Display", serif)',
            fontSize: '22px',
            fontStyle: 'italic',
            fontWeight: 400,
            lineHeight: 1.6,
            color: 'var(--ink)',
            margin: '0 0 24px 0',
          }}>
            &ldquo;The kind of political intelligence tool South Africa has been missing.&rdquo;
          </blockquote>
          <p style={{
            fontSize: '11px',
            letterSpacing: '0.15em',
            textTransform: 'uppercase' as const,
            color: 'var(--ink-muted)',
            fontFamily: 'var(--font-mono, "IBM Plex Mono", monospace)',
          }}>
            &mdash; Communications Director, Major SA Political Party
          </p>
        </div>
      </section>

      {/* Pricing */}
      <section id="pricing" className="border-t border-[var(--border)] py-20 px-8 marketing-container">
        <div className="max-w-4xl mx-auto">
          <h2 className="font-display text-2xl font-semibold text-[var(--ink)] mb-8">Pricing</h2>
          <div className="pricing-overflow">
            <div className="pricing-table">
              <div className="flex items-center border-b border-[var(--border-strong)] pb-3">
                <span className="label-caps flex-1">TIER</span>
                <span className="label-caps w-36 text-right">PRICE</span>
                <span className="label-caps w-24 text-right">ENTITIES</span>
                <span className="label-caps w-28 text-right">AGENT QUERIES</span>
                <span className="label-caps w-40 text-right">KEY FEATURE</span>
                <span className="w-32" />
              </div>
              {[
                { tier: 'Monitor', price: 'R900/month', entities: '30', queries: '5/day', feature: 'Weekly Brief' },
                { tier: 'Intelligence', price: 'R3,500/month', entities: '80', queries: '20/day', feature: 'Live Dashboard + Agent' },
                { tier: 'Enterprise', price: 'R15,000/month', entities: 'Unlimited', queries: '100/day', feature: 'Full access + API' },
              ].map((row) => (
                <div key={row.tier} className="flex items-center py-4 border-b border-[var(--border)]">
                  <span className="text-sm font-medium text-[var(--ink)] flex-1">{row.tier}</span>
                  <span className="font-mono text-sm text-[var(--ink)] w-36 text-right">{row.price}</span>
                  <span className="font-mono text-sm text-[var(--ink-secondary)] w-24 text-right">{row.entities}</span>
                  <span className="font-mono text-sm text-[var(--ink-secondary)] w-28 text-right">{row.queries}</span>
                  <span className="text-sm text-[var(--ink-secondary)] w-40 text-right">{row.feature}</span>
                  <span className="w-32 text-right">
                    <button
                      onClick={openRequestModal}
                      style={{
                        display: 'inline-block',
                        background: 'var(--accent)',
                        color: '#FAFAF8',
                        padding: '6px 14px',
                        fontSize: '13px',
                        letterSpacing: '0.08em',
                        textTransform: 'uppercase' as const,
                        textDecoration: 'none',
                        border: 'none',
                        cursor: 'pointer',
                        transition: 'background 0.2s ease, transform 0.1s ease',
                        borderRadius: '2px',
                        fontFamily: 'inherit',
                      }}
                      onMouseEnter={handleBtnEnter}
                      onMouseLeave={handleBtnLeave}
                    >
                      ACCESS &rarr;
                    </button>
                  </span>
                </div>
              ))}
            </div>
          </div>
          <p style={{
            fontSize: '12px',
            color: 'var(--ink-muted)',
            marginTop: '16px',
            fontFamily: 'var(--font-mono, "IBM Plex Mono", monospace)',
            letterSpacing: '0.05em'
          }}>
            * Early access pricing. Entity limits will be reviewed post-launch.
          </p>
        </div>
      </section>

      {/* Contact */}
      <section id="contact" className="border-t border-[var(--border)] py-16 px-8 marketing-container">
        <div className="max-w-3xl mx-auto">
          <h2 className="font-display text-2xl font-semibold text-[var(--ink)] mb-3">Get in touch</h2>
          <p className="text-sm text-[var(--ink-secondary)] mb-6">
            Request access or ask any questions about OpenPulse Intelligence.
          </p>
          <a
            href="mailto:hello@openpulse.co.za"
            className="text-sm font-medium text-[var(--accent)] hover:text-[var(--accent-dark)] transition-colors"
          >
            hello@openpulse.co.za
          </a>
        </div>
      </section>

      {/* Footer */}
      <footer className="border-t border-[var(--border)] py-8 px-8 marketing-container">
        <div className="max-w-6xl mx-auto flex items-center justify-between">
          <span className="text-sm text-[var(--ink-muted)]">
            &copy; 2026 OpenPulse Intelligence (Pty) Ltd
          </span>
          <div className="flex items-center gap-6">
            <span className="text-sm text-[var(--ink-muted)] hover:text-[var(--ink-secondary)] transition-colors cursor-pointer">
              Privacy Policy
            </span>
            <span className="text-sm text-[var(--ink-muted)] hover:text-[var(--ink-secondary)] transition-colors cursor-pointer">
              Terms of Service
            </span>
            <a href="mailto:hello@openpulse.co.za" className="text-sm text-[var(--ink-muted)] hover:text-[var(--ink-secondary)] transition-colors">
              Contact
            </a>
          </div>
        </div>
      </footer>

      {/* Request Access Modal */}
      {modalOpen && (
        <div
          onClick={() => setModalOpen(false)}
          style={{
            position: 'fixed',
            inset: 0,
            background: 'rgba(0,0,0,0.6)',
            zIndex: 1000,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: '24px',
          }}
        >
          <div
            onClick={e => e.stopPropagation()}
            style={{
              background: 'var(--bg-surface)',
              border: '1px solid var(--border)',
              padding: '40px',
              maxWidth: '480px',
              width: '100%',
              maxHeight: '90vh',
              overflowY: 'auto',
            }}
          >
            {submitted ? (
              <div style={{ textAlign: 'center', padding: '24px 0' }}>
                <p style={{
                  fontFamily: 'var(--font-display,"Playfair Display",serif)',
                  fontSize: '22px',
                  color: 'var(--ink)',
                  marginBottom: '8px',
                }}>Request received.</p>
                <p style={{ fontSize: '14px', color: 'var(--ink-secondary)' }}>
                  We’ll review it and respond with onboarding details.
                </p>
              </div>
            ) : (
              <>
                <div style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'flex-start',
                  marginBottom: '32px',
                }}>
                  <div>
                    <p style={{
                      fontSize: '11px',
                      letterSpacing: '0.15em',
                      textTransform: 'uppercase' as const,
                      color: 'var(--ink-muted)',
                      fontFamily: 'var(--font-mono,"IBM Plex Mono",monospace)',
                      marginBottom: '8px',
                    }}>REQUEST ACCESS</p>
                    <h2 style={{
                      fontFamily: 'var(--font-display,"Playfair Display",serif)',
                      fontSize: '22px',
                      fontWeight: 600,
                      color: 'var(--ink)',
                      margin: 0,
                    }}>Get started with OpenPulse</h2>
                  </div>
                  <button
                    onClick={() => setModalOpen(false)}
                    style={{
                      background: 'none',
                      border: 'none',
                      cursor: 'pointer',
                      fontSize: '22px',
                      color: 'var(--ink-muted)',
                      lineHeight: 1,
                      padding: '0 4px',
                    }}
                  >&times;</button>
                </div>

                <form onSubmit={handleSubmit}>
                  {[
                    { key: 'name', label: 'Full name', placeholder: 'Your name', required: true },
                    { key: 'organisation', label: 'Organisation', placeholder: 'Party, NGO, or firm', required: false },
                    { key: 'email', label: 'Email address', placeholder: 'you@organisation.com', required: true },
                    { key: 'role_title', label: 'Role title', placeholder: 'Your role', required: false },
                    { key: 'intended_use', label: 'Intended use', placeholder: 'Tell us how you plan to use OpenPulse', required: true, multiline: true },
                  ].map(field => (
                    <div key={field.key} style={{ marginBottom: '20px' }}>
                      <label style={{
                        display: 'block',
                        fontSize: '11px',
                        letterSpacing: '0.12em',
                        textTransform: 'uppercase' as const,
                        color: 'var(--ink-muted)',
                        fontFamily: 'var(--font-mono,"IBM Plex Mono",monospace)',
                        marginBottom: '6px',
                      }}>
                        {field.label}{field.required && ' *'}
                      </label>
                      {field.multiline ? (
                        <textarea
                          placeholder={field.placeholder}
                          value={formState[field.key as keyof typeof formState]}
                          onChange={e => setFormState(prev => ({
                            ...prev,
                            [field.key]: e.target.value,
                          }))}
                          rows={4}
                          style={{
                            width: '100%',
                            padding: '10px 12px',
                            background: 'var(--bg-base)',
                            border: '1px solid var(--border)',
                            color: 'var(--ink)',
                            fontSize: '14px',
                            outline: 'none',
                            boxSizing: 'border-box' as const,
                            fontFamily: 'inherit',
                            resize: 'vertical' as const,
                          }}
                        />
                      ) : (
                        <input
                          type={field.key === 'email' ? 'email' : 'text'}
                          placeholder={field.placeholder}
                          value={formState[field.key as keyof typeof formState]}
                          onChange={e => setFormState(prev => ({
                            ...prev,
                            [field.key]: e.target.value,
                          }))}
                          style={{
                            width: '100%',
                            padding: '10px 12px',
                            background: 'var(--bg-base)',
                            border: '1px solid var(--border)',
                            color: 'var(--ink)',
                            fontSize: '14px',
                            outline: 'none',
                            boxSizing: 'border-box' as const,
                            fontFamily: 'inherit',
                          }}
                        />
                      )}
                    </div>
                  ))}

                  {submitError && (
                    <p style={{
                      fontSize: '12px',
                      color: 'var(--negative)',
                      marginBottom: '12px',
                    }}>
                      {submitError}
                    </p>
                  )}

                  <button
                    type="submit"
                    disabled={submitting || !formState.name || !formState.email || !formState.intended_use}
                    style={{
                      width: '100%',
                      padding: '14px',
                      background: (!formState.name || !formState.email || !formState.intended_use)
                        ? 'var(--ink-muted)' : 'var(--accent)',
                      color: '#FAFAF8',
                      border: 'none',
                      cursor: (!formState.name || !formState.email || !formState.intended_use)
                        ? 'not-allowed' : 'pointer',
                      fontSize: '12px',
                      letterSpacing: '0.12em',
                      textTransform: 'uppercase' as const,
                      fontFamily: 'var(--font-mono,"IBM Plex Mono",monospace)',
                      transition: 'background 0.2s ease',
                      marginTop: '8px',
                    }}
                  >
                    {submitting ? 'SENDING...' : 'SEND REQUEST'}
                  </button>
                </form>

                <p style={{
                  fontSize: '11px',
                  color: 'var(--ink-muted)',
                  marginTop: '16px',
                  textAlign: 'center',
                }}>
                  We onboard by invitation only.
                  Access is granted within 24 hours.
                </p>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
