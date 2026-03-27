'use client';

import { UserButton } from '@clerk/nextjs';
import { ThemeToggle } from '@/components/ThemeToggle';
import { PipelineStatus } from '@/components/dashboard/PipelineStatus';

export function TopBar() {
  return (
    <header className="fixed top-0 left-0 right-0 h-12 border-b border-[var(--border)] bg-[var(--bg-base)] z-50 flex items-center px-6">
      <div className="flex items-center gap-3">
        <span className="font-display text-lg font-semibold text-[var(--accent)] tracking-tight">
          OPENPULSE
        </span>
        <span className="label-caps hidden sm:inline">INTELLIGENCE TERMINAL</span>
      </div>

      <div className="flex-1 flex justify-center">
        <PipelineStatus />
      </div>

      <div className="flex items-center gap-4">
        <ThemeToggle />
        <UserButton />
      </div>
    </header>
  );
}
