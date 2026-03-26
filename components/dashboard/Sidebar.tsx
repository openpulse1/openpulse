'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import {
  LayoutDashboard,
  Search,
  TrendingUp,
  Newspaper,
  Map,
  Bell,
  MessageSquare,
  Archive,
  Settings,
  HelpCircle,
  Plus,
} from 'lucide-react';

const NAV_ITEMS = [
  { label: 'Intelligence', icon: LayoutDashboard, href: '/dashboard' },
  { label: 'Entities', icon: Search, href: '/dashboard/entities' },
  { label: 'Narratives', icon: TrendingUp, href: '/dashboard/narratives' },
  { label: 'Sources', icon: Newspaper, href: '/dashboard/sources' },
  { label: 'IEC / LGE 2026', icon: Map, href: '/dashboard/iec' },
  { label: 'Alerts', icon: Bell, href: '/dashboard/alerts' },
  { label: 'Agent', icon: MessageSquare, href: '/dashboard/agent' },
  { label: 'Archives', icon: Archive, href: '/dashboard/archives' },
];

export function Sidebar() {
  const pathname = usePathname();

  return (
    <aside className="fixed left-0 top-0 bottom-0 w-60 bg-[var(--bg-surface)] border-r border-[var(--border)] flex flex-col z-40 max-[1200px]:w-14">
      {/* Logo */}
      <div className="h-12 flex items-center px-4 border-b border-[var(--border)] max-[1200px]:justify-center max-[1200px]:px-0">
        <span className="font-display font-bold text-[var(--accent)] text-sm tracking-wide max-[1200px]:hidden">
          OPENPULSE
        </span>
        <span className="hidden max-[1200px]:block text-[var(--accent)] font-display font-bold text-xs">OP</span>
      </div>

      {/* Nav */}
      <nav className="flex-1 py-2 overflow-y-auto">
        {NAV_ITEMS.map((item) => {
          const active = pathname === item.href || (item.href !== '/' && pathname.startsWith(item.href));
          const Icon = item.icon;
          return (
            <Link
              key={item.href}
              href={item.href}
              className={`flex items-center gap-3 px-4 py-2 mx-1 rounded-md text-sm transition-colors duration-150 relative group max-[1200px]:justify-center max-[1200px]:px-0 max-[1200px]:mx-0 ${
                active
                  ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)]'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-elevated)]'
              }`}
            >
              {active && (
                <span className="absolute left-0 top-1 bottom-1 w-0.5 bg-[var(--accent)] rounded-r" />
              )}
              <Icon size={16} />
              <span className="max-[1200px]:hidden">{item.label}</span>
              {/* Tooltip for collapsed */}
              <span className="hidden max-[1200px]:group-hover:block absolute left-14 bg-[var(--bg-elevated)] text-[var(--text-primary)] text-xs px-2 py-1 rounded shadow-lg whitespace-nowrap z-50 border border-[var(--border)]">
                {item.label}
              </span>
            </Link>
          );
        })}
      </nav>

      {/* Bottom section */}
      <div className="p-3 border-t border-[var(--border)] space-y-2 max-[1200px]:p-1">
        <button className="w-full flex items-center justify-center gap-2 px-3 py-2 bg-[var(--accent)] text-white text-sm rounded-md font-medium hover:brightness-110 transition-all">
          <Plus size={14} />
          <span className="max-[1200px]:hidden">New Dossier</span>
        </button>
        <div className="flex items-center gap-2 px-2 max-[1200px]:justify-center">
          <span className="w-1.5 h-1.5 rounded-full bg-[var(--positive)] animate-pulse-dot" />
          <span className="text-xs text-[var(--text-muted)] max-[1200px]:hidden">System healthy</span>
        </div>
        <div className="flex gap-1 max-[1200px]:flex-col max-[1200px]:items-center">
          <Link href="/settings" className="flex items-center gap-2 px-2 py-1 text-xs text-[var(--text-muted)] hover:text-[var(--text-secondary)] transition-colors">
            <Settings size={12} />
            <span className="max-[1200px]:hidden">Settings</span>
          </Link>
          <Link href="/support" className="flex items-center gap-2 px-2 py-1 text-xs text-[var(--text-muted)] hover:text-[var(--text-secondary)] transition-colors">
            <HelpCircle size={12} />
            <span className="max-[1200px]:hidden">Support</span>
          </Link>
        </div>
      </div>
    </aside>
  );
}
