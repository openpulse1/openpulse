'use client';

import { UserButton } from '@clerk/nextjs';
import { ThemeToggle } from '@/components/ThemeToggle';
import { PipelineStatus } from '@/components/dashboard/PipelineStatus';

export function TopBar() {
  return (
    <header className="fixed top-0 left-60 right-0 h-12 bg-[var(--bg-surface)] border-b border-[var(--border)] flex items-center justify-between px-4 z-30 max-[1200px]:left-14">
      {/* Left: Brand */}
      <span className="font-display font-bold text-[var(--accent)] text-sm tracking-wide">
        OpenPulse
      </span>

      {/* Center: Pipeline stats */}
      <div className="hidden md:block">
        <PipelineStatus />
      </div>

      {/* Right: Controls */}
      <div className="flex items-center gap-3">
        <ThemeToggle />
        <span
          className="text-[10px] px-2 py-0.5 rounded-full border border-[var(--border-bright)] text-[var(--accent)] font-mono"
          style={{ fontFamily: 'var(--font-jetbrains-mono)' }}
        >
          PRO
        </span>
        <UserButton
          appearance={{
            elements: {
              avatarBox: 'w-7 h-7',
            },
          }}
        />
      </div>
    </header>
  );
}
