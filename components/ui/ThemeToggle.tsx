'use client';

import { useEffect, useSyncExternalStore } from 'react';

type Theme = 'dark' | 'light';

const THEME_EVENT = 'op-theme-change';

function subscribe(callback: () => void) {
  window.addEventListener(THEME_EVENT, callback);
  window.addEventListener('storage', callback);
  return () => {
    window.removeEventListener(THEME_EVENT, callback);
    window.removeEventListener('storage', callback);
  };
}

function getSnapshot(): Theme {
  return localStorage.getItem('op-theme') === 'light' ? 'light' : 'dark';
}

function getServerSnapshot(): Theme {
  return 'dark';
}

// Keeps both theme mechanisms in sync: data-theme drives the --op-* token
// system; the legacy .dark class drives the old --bg-base/--ink tokens still
// used by pages that have not been ported to design system v2.
function applyTheme(theme: Theme) {
  document.documentElement.setAttribute('data-theme', theme);
  document.documentElement.classList.toggle('dark', theme === 'dark');
}

export function ThemeToggle() {
  const theme = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);

  useEffect(() => {
    applyTheme(theme);
  }, [theme]);

  const toggle = () => {
    const next: Theme = theme === 'dark' ? 'light' : 'dark';
    localStorage.setItem('op-theme', next);
    window.dispatchEvent(new Event(THEME_EVENT));
  };

  return (
    <button
      onClick={toggle}
      style={{
        background: 'none',
        border: 'none',
        cursor: 'pointer',
        color: 'var(--op-text-label)',
        fontFamily: 'var(--op-font-body)',
        fontSize: '10px',
        textTransform: 'uppercase',
        letterSpacing: '0.06em',
        padding: '0',
        transition: 'color var(--op-motion-fast)',
      }}
      onMouseEnter={(e) => (e.currentTarget.style.color = 'var(--op-text-primary)')}
      onMouseLeave={(e) => (e.currentTarget.style.color = 'var(--op-text-label)')}
      aria-label="Toggle theme"
    >
      {theme === 'dark' ? '☀ LIGHT' : '☾ DARK'}
    </button>
  );
}
