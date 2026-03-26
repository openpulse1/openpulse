'use client';

import { Sun, Moon } from 'lucide-react';
import { useTheme } from '@/components/ThemeProvider';

export function ThemeToggle() {
  const { theme, toggleTheme } = useTheme();

  return (
    <button
      onClick={toggleTheme}
      className="p-1.5 rounded-md transition-colors duration-200 hover:bg-[var(--bg-elevated)]"
      aria-label={`Switch to ${theme === 'dark' ? 'light' : 'dark'} mode`}
    >
      {theme === 'dark' ? (
        <Sun size={16} className="text-[var(--text-secondary)]" />
      ) : (
        <Moon size={16} className="text-[var(--text-secondary)]" />
      )}
    </button>
  );
}
