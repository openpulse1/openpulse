'use client';

interface TrendArrowProps {
  trend: 'rising' | 'falling' | 'stable';
}

export function TrendArrow({ trend }: TrendArrowProps) {
  if (trend === 'rising') {
    return <span className="text-[var(--positive)] text-sm">&#8593;</span>;
  }
  if (trend === 'falling') {
    return <span className="text-[var(--negative)] text-sm">&#8595;</span>;
  }
  return <span className="text-[var(--warning)] text-sm">&#8594;</span>;
}
