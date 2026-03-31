'use client';

import { useEffect } from 'react';
import Link from 'next/link';
import { ThemeToggle } from '@/components/ThemeToggle';

export default function LandingPage() {
  // Force light mode on marketing site — dashboard ThemeProvider may have set html.dark
  useEffect(() => {
    
  }, []);

  return (
    <div className="min-h-screen bg-[var(--bg-base)] text-[var(--ink)]">
      {/* Navigation */}
      <nav className="border-b border-[var(--border)] px-8 py-4 flex items-center justify-between max-w-6xl mx-auto">
        <Link href="/" style={{textDecoration:"none"}}><span className="font-display text-lg font-semibold text-[var(--accent)] tracking-tight cursor-pointer">OPENPULSE</span></Link>
        <div className="flex items-center gap-8">
          <a href="#features" className="text-sm text-[var(--ink-secondary)] hover:text-[var(--ink)] transition-colors nav-links">
            Features
          </a>
          <a href="#pricing" className="text-sm text-[var(--ink-secondary)] hover:text-[var(--ink)] transition-colors nav-links">
            Pricing
          </a>
          <a href="#contact" className="text-sm text-[var(--ink-secondary)] hover:text-[var(--ink)] transition-colors nav-links">
            Contact
          </a>
          <ThemeToggle />
          <a
            href="mailto:hello@openpulse.co.za?subject=OpenPulse%20Access%20Request"
            className="text-sm font-medium text-[var(--accent)] hover:text-[var(--accent-dark)] transition-colors tracking-[0.05em]"
          >
            Request Access
          </a>
        </div>
      </nav>

      {/* Hero */}
      <section className="max-w-3xl mx-auto px-8 pt-24 pb-20">
        <h1 className="font-display text-[2.75rem] leading-[1.15] font-bold text-[var(--ink)] hero-headline">
          South African Political Intelligence{' '}
          <span className="block mt-1">For Those Who Cannot Afford</span>
          <span className="block mt-1">to Be Surprised.</span>
        </h1>
        <p className="text-lg text-[var(--ink-secondary)] mt-8 leading-relaxed max-w-xl">
          Real-time media monitoring, narrative tracking, and AI-powered
          analysis. Built for political parties, NGOs, and communications
          professionals operating in South Africa.
        </p>
        <div className="flex items-center gap-6 mt-10">
          <ThemeToggle />
          <a
            href="mailto:hello@openpulse.co.za?subject=OpenPulse%20Access%20Request"
            className="inline-block bg-[var(--accent)] text-white px-6 py-3 text-sm font-medium tracking-[0.08em] hover:bg-[var(--accent-dark)] transition-colors"
          >
            REQUEST ACCESS →
          </a>
          <a
            href="#features"
            className="text-sm text-[var(--ink-secondary)] hover:text-[var(--ink)] transition-colors"
          >
            See How It Works
          </a>
        </div>
      </section>

      {/* Pipeline indicator */}
      <div className="border-t border-b border-[var(--border)] py-3 px-8">
        <div className="max-w-6xl mx-auto flex items-center gap-3">
          <span className="w-1.5 h-1.5 rounded-full bg-[var(--positive)] animate-pulse-dot" />
          <span className="label-caps">PIPELINE LIVE</span>
          <span className="label-caps text-[var(--ink-muted)]">
            · Continuously monitoring SA political discourse
          </span>
        </div>
      </div>

      {/* Features */}
      <section id="features" className="max-w-6xl mx-auto px-8 py-20">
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

      {/* Pricing */}
      <section id="pricing" className="border-t border-[var(--border)] py-20 px-8">
        <div className="max-w-4xl mx-auto">
          <h2 className="font-display text-2xl font-semibold text-[var(--ink)] mb-8">Pricing</h2>
          <div>
            <div className="flex items-center border-b border-[var(--border-strong)] pb-3">
              <span className="label-caps flex-1">TIER</span>
              <span className="label-caps w-36 text-right">PRICE</span>
              <span className="label-caps w-24 text-right">ENTITIES</span>
              <span className="label-caps w-28 text-right">AGENT QUERIES</span>
              <span className="label-caps w-40 text-right">KEY FEATURE</span>
              <span className="w-32" />
            </div>
            {[
              { tier: 'Monitor', price: 'R900/month', entities: '8', queries: '5/day', feature: 'Weekly Brief' },
              { tier: 'Intelligence', price: 'R3,500/month', entities: '20', queries: '20/day', feature: 'Live Dashboard + Agent' },
              { tier: 'Enterprise', price: 'R15,000/month', entities: 'Unlimited', queries: '100/day', feature: 'Full access + API' },
            ].map((row) => (
              <div key={row.tier} className="flex items-center py-4 border-b border-[var(--border)]">
                <span className="text-sm font-medium text-[var(--ink)] flex-1">{row.tier}</span>
                <span className="font-mono text-sm text-[var(--ink)] w-36 text-right">{row.price}</span>
                <span className="font-mono text-sm text-[var(--ink-secondary)] w-24 text-right">{row.entities}</span>
                <span className="font-mono text-sm text-[var(--ink-secondary)] w-28 text-right">{row.queries}</span>
                <span className="text-sm text-[var(--ink-secondary)] w-40 text-right">{row.feature}</span>
                <span className="w-32 text-right">
                  <a
                    href="mailto:hello@openpulse.co.za?subject=OpenPulse%20Access%20Request"
                    className="text-xs font-medium text-[var(--accent)] hover:text-[var(--accent-dark)] tracking-[0.08em] transition-colors"
                  >
                    REQUEST ACCESS
                  </a>
                </span>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* Contact */}
      <section id="contact" className="border-t border-[var(--border)] py-16 px-8">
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
      <footer className="border-t border-[var(--border)] py-8 px-8">
        <div className="max-w-6xl mx-auto flex items-center justify-between">
          <span className="text-sm text-[var(--ink-muted)]">
            © 2026 OpenPulse Intelligence (Pty) Ltd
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
    </div>
  );
}
