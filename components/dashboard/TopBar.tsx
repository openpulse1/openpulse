'use client';

import { UserButton } from '@clerk/nextjs';
import Link from 'next/link';
import { Bell } from 'lucide-react';
import { ThemeToggle } from '@/components/ui/ThemeToggle';
import { PipelineStatus } from '@/components/dashboard/PipelineStatus';

interface TopBarProps {
  onMenuToggle?: () => void;
}

export function TopBar({ onMenuToggle }: TopBarProps) {
  return (
    <header className="fixed top-0 left-0 right-0 h-12 border-b border-[var(--border)] bg-[var(--bg-base)] z-50 flex items-center px-6">
      <div className="flex items-center gap-3">
        {/* Hamburger — hidden by default, shown on mobile via CSS */}
        <button
          onClick={onMenuToggle}
          className="hidden hamburger-btn items-center justify-center w-8 h-8 text-[var(--ink-muted)] hover:text-[var(--ink)] transition-colors"
          aria-label="Toggle menu"
        >
          <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
            <line x1="2" y1="4" x2="16" y2="4" />
            <line x1="2" y1="9" x2="16" y2="9" />
            <line x1="2" y1="14" x2="16" y2="14" />
          </svg>
        </button>
        <span className="font-display text-lg font-semibold text-[var(--accent)] tracking-tight">
          OPENPULSE
        </span>
        <span className="label-caps hidden sm:inline">INTELLIGENCE TERMINAL</span>
      </div>

      <div className="flex-1 flex justify-center dashboard-topbar-center">
        <PipelineStatus />
      </div>

      <div className="flex items-center gap-4">
        <Link
          href="/dashboard/signals"
          className="hidden items-center gap-1.5 text-[0.625rem] font-medium uppercase tracking-[0.12em] text-[var(--ink-muted)] transition-colors hover:text-[var(--accent)] sm:flex"
        >
          <Bell size={13} strokeWidth={1.8} />
          <span>Signals</span>
        </Link>
        <ThemeToggle />
        <UserButton />
      </div>
    </header>
  );
}
