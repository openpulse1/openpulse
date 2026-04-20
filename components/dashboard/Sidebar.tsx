'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';

const NAV_ITEMS = [
  { label: 'INTELLIGENCE', href: '/dashboard' },
  { label: 'ENTITIES', href: '/dashboard/entities' },
  { label: 'NARRATIVES', href: '/dashboard/narratives' },
  { label: 'SOCIAL', href: '/dashboard/social' },
  { label: 'SOURCES', href: '/dashboard/sources' },
  { label: 'IEC / LGE 2026', href: '/dashboard/iec' },
  { label: 'ALERTS →', href: '/dashboard/entities' },
  { label: 'AGENT', href: '/dashboard/agent' },
];

interface SidebarProps {
  mobileOpen?: boolean;
  onClose?: () => void;
}

export function Sidebar({ mobileOpen, onClose }: SidebarProps) {
  const pathname = usePathname();

  const isActive = (href: string) => {
    if (href === '/dashboard') return pathname === '/dashboard';
    return pathname.startsWith(href);
  };

  return (
    <aside className={`fixed left-0 top-12 bottom-0 w-[220px] border-r border-[var(--border)] bg-[var(--bg-base)] z-40 flex flex-col dashboard-sidebar ${mobileOpen ? 'mobile-open' : ''}`}>
      {/* Mobile close button */}
      {mobileOpen && (
        <button
          onClick={onClose}
          className="absolute top-4 right-4 text-[var(--ink-muted)] hover:text-[var(--ink)] text-xl md:hidden"
          aria-label="Close menu"
        >
          &times;
        </button>
      )}
      <nav className="flex-1 pt-6">
        {NAV_ITEMS.map((item) => (
          <Link
            key={item.href}
            href={item.href}
            onClick={onClose}
            className={`block px-6 py-2.5 text-[0.8125rem] font-medium tracking-[0.08em] transition-colors relative ${
              isActive(item.href)
                ? 'text-[var(--ink)] before:absolute before:left-0 before:top-1 before:bottom-1 before:w-[2px] before:bg-[var(--accent)]'
                : 'text-[var(--ink-muted)] hover:text-[var(--ink-secondary)]'
            }`}
          >
            {item.label}
          </Link>
        ))}
      </nav>

      <div className="px-6 pb-6 border-t border-[var(--border)] pt-4">
        <Link
          href="/dashboard/agent"
          onClick={onClose}
          className="block text-[0.8125rem] font-medium text-[var(--ink-muted)] hover:text-[var(--accent)] transition-colors tracking-[0.08em]"
        >
          + NEW BRIEF
        </Link>
        <a
          href="mailto:hello@openpulse.co.za"
          className="block text-[0.8125rem] text-[var(--ink-muted)] hover:text-[var(--ink-secondary)] transition-colors tracking-[0.08em] mt-3"
        >
          SUPPORT
        </a>
        <div className="mt-4 flex items-center gap-2">
          <span className="w-1.5 h-1.5 rounded-full bg-[var(--positive)] animate-pulse-dot" />
          <span className="label-caps">LIVE</span>
        </div>
      </div>
    </aside>
  );
}
