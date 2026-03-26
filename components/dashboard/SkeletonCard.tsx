'use client';

interface SkeletonCardProps {
  lines?: number;
  className?: string;
}

export function SkeletonCard({ lines = 3, className = '' }: SkeletonCardProps) {
  return (
    <div className={`rounded-lg p-4 bg-[var(--bg-card)] border border-[var(--border)] ${className}`}>
      <div className="animate-pulse space-y-3">
        <div className="h-4 bg-[var(--bg-elevated)] rounded w-3/4" />
        {Array.from({ length: lines - 1 }).map((_, i) => (
          <div key={i} className="h-3 bg-[var(--bg-elevated)] rounded" style={{ width: `${60 + Math.random() * 30}%` }} />
        ))}
      </div>
    </div>
  );
}
