export function cleanNarrativeLabel(label: string): string {
  if (!label) return 'Narrative Shift';
  const l = label.toLowerCase();
  if (l.includes('spike') && l.includes('negative'))
    return 'Negative Sentiment Spike';
  if (l.includes('spike') && l.includes('positive'))
    return 'Positive Sentiment Surge';
  if (l.includes('leadership') && l.includes('fire'))
    return 'Leadership Under Fire';
  if (l.includes('leadership') && l.includes('momentum'))
    return 'Leadership Momentum Building';
  if (l.includes('corruption')) return 'Corruption Narrative';
  if (l.includes('coalition')) return 'Coalition Dynamics';
  if (l.includes('accountability')) return 'Accountability Pressure';
  return label
    .replace(/_/g, ' ')
    .replace(/\b\w/g, c => c.toUpperCase())
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 55);
}
