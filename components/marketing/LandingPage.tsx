'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { Monitor, MessageSquare, Map, Check } from 'lucide-react';

function AnimatedNumber({ target, suffix = '' }: { target: number; suffix?: string }) {
  const [value, setValue] = useState(0);
  const ref = useRef<HTMLSpanElement>(null);
  const started = useRef(false);

  useEffect(() => {
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting && !started.current) {
          started.current = true;
          const duration = 1500;
          const start = Date.now();
          const animate = () => {
            const elapsed = Date.now() - start;
            const progress = Math.min(elapsed / duration, 1);
            const eased = 1 - Math.pow(1 - progress, 3);
            setValue(Math.floor(eased * target));
            if (progress < 1) requestAnimationFrame(animate);
          };
          animate();
        }
      },
      { threshold: 0.5 }
    );
    if (ref.current) observer.observe(ref.current);
    return () => observer.disconnect();
  }, [target]);

  return (
    <span ref={ref} style={{ fontFamily: 'var(--font-jetbrains-mono)' }}>
      {value.toLocaleString()}{suffix}
    </span>
  );
}

const TIERS = [
  {
    name: 'Monitor',
    price: 'R900',
    period: '/month',
    features: ['5 entity watchlist', '10 RSS sources', 'Daily digest email', 'Basic sentiment scores', 'Email alerts'],
  },
  {
    name: 'Intelligence',
    price: 'R3,500',
    period: '/month',
    features: ['15 entity watchlist', '25 RSS + social sources', 'AI Intelligence Agent', 'Narrative shift detection', 'Weekly PDF briefs', 'Co-occurrence analysis', 'Priority support'],
    popular: true,
  },
  {
    name: 'Enterprise',
    price: 'R15,000',
    period: '/month',
    features: ['Unlimited entities', 'All sources + custom scrapers', 'Dedicated agent instance', 'Custom alert webhooks', 'API access', 'White-label briefs', 'Provincial segmentation', 'SLA guarantee'],
  },
];

export default function LandingPage() {
  // Landing page component - rendered at / for unauthenticated users
  return (
    <>
      {/* Navigation */}
      <nav className="fixed top-0 left-0 right-0 z-50 border-b border-[var(--border)] bg-[var(--bg-base)]/90 backdrop-blur-sm">
        <div className="max-w-6xl mx-auto px-6 h-14 flex items-center justify-between">
          <span className="font-display font-bold text-[var(--accent)] text-lg tracking-wide">
            OpenPulse
          </span>
          <div className="flex items-center gap-6">
            <a href="#pricing" className="text-sm text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-colors">
              Pricing
            </a>
            <Link
              href="/sign-in"
              className="text-sm px-4 py-1.5 rounded-lg bg-[var(--accent)] text-white font-medium hover:brightness-110 transition-all"
            >
              Sign In
            </Link>
          </div>
        </div>
      </nav>

      {/* Hero */}
      <section className="pt-32 pb-20 px-6">
        <div className="max-w-4xl mx-auto text-center">
          <h1 className="font-display text-4xl md:text-5xl font-extrabold text-[var(--text-primary)] leading-tight tracking-tight">
            South African Political
            <br />
            Intelligence. <span className="text-[var(--accent)]">In Real Time.</span>
          </h1>
          <p className="mt-6 text-lg text-[var(--text-secondary)] max-w-2xl mx-auto leading-relaxed">
            Track entity sentiment, narrative shifts, and political risk across 7,000+ articles from 40+ SA sources.
            Built for parties, NGOs, and communications firms.
          </p>
          <div className="flex items-center justify-center gap-4 mt-8">
            <Link
              href="/sign-up"
              className="px-6 py-3 bg-[var(--accent)] text-white font-display font-semibold rounded-lg hover:brightness-110 transition-all shadow-[var(--shadow-glow)]"
            >
              Request Access
            </Link>
            <Link
              href="#features"
              className="px-6 py-3 border border-[var(--border-bright)] text-[var(--text-secondary)] font-display font-semibold rounded-lg hover:bg-[var(--bg-elevated)] transition-all"
            >
              View Demo
            </Link>
          </div>
        </div>
      </section>

      {/* Live Stats Bar */}
      <section className="py-8 border-y border-[var(--border)] bg-[var(--bg-surface)]">
        <div className="max-w-5xl mx-auto flex flex-wrap items-center justify-center gap-8 px-6 text-sm text-[var(--text-secondary)]">
          <span><AnimatedNumber target={7222} suffix="+" /> Articles</span>
          <span className="text-[var(--text-muted)]">&middot;</span>
          <span><AnimatedNumber target={126} /> Entities</span>
          <span className="text-[var(--text-muted)]">&middot;</span>
          <span><AnimatedNumber target={29} /> YouTube Channels</span>
          <span className="text-[var(--text-muted)]">&middot;</span>
          <span><AnimatedNumber target={20} /> RSS Feeds</span>
          <span className="text-[var(--text-muted)]">&middot;</span>
          <span className="text-[var(--positive)]">Live 24/7</span>
        </div>
      </section>

      {/* Features */}
      <section id="features" className="py-20 px-6">
        <div className="max-w-5xl mx-auto">
          <h2 className="font-display text-2xl font-bold text-[var(--text-primary)] text-center mb-12">
            Built for South Africa&apos;s political landscape
          </h2>
          <div className="grid grid-cols-3 gap-6 max-[768px]:grid-cols-1">
            {[
              {
                icon: Monitor,
                title: 'Intelligence Terminal',
                desc: 'Real-time sentiment tracking across SA media, social, and government sources.',
              },
              {
                icon: MessageSquare,
                title: 'AI Intelligence Agent',
                desc: 'Ask questions in plain English. Get analyst-grade answers from live pipeline data.',
              },
              {
                icon: Map,
                title: 'LGE 2026 Tracking',
                desc: "Provincial sentiment analysis and party tracking ahead of South Africa's most contested elections.",
              },
            ].map(({ icon: Icon, title, desc }) => (
              <div key={title} className="p-6 rounded-xl bg-[var(--bg-card)] border border-[var(--border)] hover:border-[var(--border-bright)] transition-all">
                <div className="w-10 h-10 rounded-lg bg-[var(--accent-glow)] flex items-center justify-center mb-4">
                  <Icon size={20} className="text-[var(--accent)]" />
                </div>
                <h3 className="font-display font-semibold text-[var(--text-primary)] mb-2">{title}</h3>
                <p className="text-sm text-[var(--text-secondary)] leading-relaxed">{desc}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* Pricing */}
      <section id="pricing" className="py-20 px-6 bg-[var(--bg-surface)]">
        <div className="max-w-5xl mx-auto">
          <h2 className="font-display text-2xl font-bold text-[var(--text-primary)] text-center mb-4">
            Pricing
          </h2>
          <p className="text-sm text-[var(--text-secondary)] text-center mb-12">
            Choose the plan that fits your intelligence needs
          </p>
          <div className="grid grid-cols-3 gap-6 max-[768px]:grid-cols-1">
            {TIERS.map((tier) => (
              <div
                key={tier.name}
                className={`p-6 rounded-xl border transition-all ${
                  tier.popular
                    ? 'bg-[var(--bg-card)] border-[var(--accent)] shadow-[var(--shadow-glow)]'
                    : 'bg-[var(--bg-card)] border-[var(--border)] hover:border-[var(--border-bright)]'
                }`}
              >
                {tier.popular && (
                  <span className="text-[9px] font-display font-semibold tracking-widest uppercase px-2 py-0.5 rounded-full bg-[var(--accent)] text-white mb-3 inline-block">
                    MOST POPULAR
                  </span>
                )}
                <h3 className="font-display font-bold text-lg text-[var(--text-primary)]">{tier.name}</h3>
                <div className="mt-2 mb-4">
                  <span className="text-3xl font-bold text-[var(--text-primary)]" style={{ fontFamily: 'var(--font-jetbrains-mono)' }}>
                    {tier.price}
                  </span>
                  <span className="text-sm text-[var(--text-muted)]">{tier.period}</span>
                </div>
                <ul className="space-y-2 mb-6">
                  {tier.features.map((f) => (
                    <li key={f} className="flex items-start gap-2 text-sm text-[var(--text-secondary)]">
                      <Check size={14} className="text-[var(--positive)] mt-0.5 shrink-0" />
                      {f}
                    </li>
                  ))}
                </ul>
                <Link
                  href="/sign-up"
                  className={`block text-center py-2 rounded-lg font-medium text-sm transition-all ${
                    tier.popular
                      ? 'bg-[var(--accent)] text-white hover:brightness-110'
                      : 'border border-[var(--border-bright)] text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]'
                  }`}
                >
                  Request Access
                </Link>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* Trust */}
      <section className="py-16 px-6">
        <div className="max-w-3xl mx-auto text-center">
          <h2 className="font-display text-xl font-bold text-[var(--text-primary)] mb-3">
            Trusted by South Africa&apos;s decision makers
          </h2>
          <p className="text-sm text-[var(--text-secondary)] leading-relaxed">
            Political parties, NGOs, communications agencies, and law firms rely on OpenPulse for real-time intelligence on South African public sentiment.
          </p>
        </div>
      </section>

      {/* Footer */}
      <footer className="border-t border-[var(--border)] py-12 px-6">
        <div className="max-w-6xl mx-auto flex flex-col md:flex-row items-start justify-between gap-8">
          <div>
            <span className="font-display font-bold text-[var(--accent)] text-lg">OpenPulse</span>
            <p className="text-xs text-[var(--text-muted)] mt-1">SA Public Sentiment Intelligence</p>
          </div>
          <div className="flex gap-8 text-sm text-[var(--text-secondary)]">
            <a href="#pricing" className="hover:text-[var(--text-primary)] transition-colors">Pricing</a>
            <Link href="/privacy" className="hover:text-[var(--text-primary)] transition-colors">Privacy Policy</Link>
            <Link href="/terms" className="hover:text-[var(--text-primary)] transition-colors">Terms</Link>
            <Link href="/contact" className="hover:text-[var(--text-primary)] transition-colors">Contact</Link>
          </div>
        </div>
        <div className="max-w-6xl mx-auto mt-8 pt-6 border-t border-[var(--border)]">
          <p className="text-xs text-[var(--text-muted)]">
            &copy; 2026 OpenPulse Intelligence (Pty) Ltd
          </p>
        </div>
      </footer>
    </>
  );
}
