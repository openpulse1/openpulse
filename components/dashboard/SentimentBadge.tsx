'use client';

interface SentimentBadgeProps {
  score: number;
  size?: 'sm' | 'md' | 'lg';
}

export function SentimentBadge({ score, size = 'md' }: SentimentBadgeProps) {
  const isPositive = score > 0.5;
  const isNegative = score < -0.5;

  const bg = isPositive
    ? 'bg-[var(--positive-bg)] text-[var(--positive)]'
    : isNegative
      ? 'bg-[var(--negative-bg)] text-[var(--negative)]'
      : 'bg-[var(--warning-bg)] text-[var(--warning)]';

  const sizeClasses = {
    sm: 'text-xs px-1.5 py-0.5',
    md: 'text-sm px-2 py-0.5',
    lg: 'text-base px-3 py-1',
  };

  const formatted = (score >= 0 ? '+' : '') + score.toFixed(2);

  return (
    <span
      className={`inline-flex items-center rounded-full font-mono font-medium ${bg} ${sizeClasses[size]}`}
      style={{ fontFamily: 'var(--font-jetbrains-mono)' }}
    >
      {formatted}
    </span>
  );
}
