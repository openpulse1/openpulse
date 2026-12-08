import { describe, expect, it } from 'vitest';
import { extractMentions } from '../lib/entities/discovery-v2/extract';
import { resolveRecord, type Registry } from '../lib/entities/discovery-v2/resolve';
import { compactRecord, compactRecordBytes, storageAlarm } from '../lib/entities/discovery-v2/compact';

const registry: Registry = { offices: [], people: [{ id: 'firoz-cachalia', name: 'Firoz Cachalia', context: [] }] };
const text = 'Acting Police Minister Firoz Cachalia said Ramokgopa and Witness T were not present. We met Firoz Cachalia later.';
const record = () => compactRecord({
  source: 'articles', recordId: 'a1', sourceDate: '2026-11-20', recordText: text,
  mentions: resolveRecord({ text, date: '2026-11-20' }, registry),
});

describe('compact records', () => {
  it('keeps each retained surface once with every span, resolved or not', () => {
    const row = record();
    expect(row.entries.map(entry => [entry.surface, entry.level, entry.spans.length])).toEqual([
      ['Firoz Cachalia', 'resolved', 2], ['Ramokgopa', 'unresolved', 1], ['Witness T', 'never_resolved', 1],
    ]);
    for (const entry of row.entries) for (const [start, end] of entry.spans) expect(text.slice(start, end)).toBe(entry.surface);
    expect(row.entries[0].ref).toBe('firoz-cachalia');
    expect(row.extraction).toBe('entity-extraction-v2.0+entity-resolver-v2.0');
  });

  it('never copies the record text and counts what it does not keep', () => {
    const row = record();
    expect(JSON.stringify(row)).not.toContain('not present');
    expect(row.dropped.common_word).toBe(1);
  });

  it('refuses a span that does not point at the surface', () => {
    const [mention] = extractMentions(text);
    expect(() => compactRecord({ source: 'articles', recordId: 'a1', sourceDate: '2026-11-20', recordText: text,
      mentions: [{ mention: { ...mention, start: mention.start + 1 }, resolution: { level: 'unresolved', reasons: [] } }] }))
      .toThrow('COMPACT_MENTION_SPAN_MISMATCH');
  });

  it('stays small for a record', () => {
    expect(compactRecordBytes(record())).toBeLessThan(900);
  });

  it('alarms on the daily budget', () => {
    const budget = { dailyBytes: 1000, warnAt: 0.8 };
    expect(storageAlarm(100, budget)).toBe('ok');
    expect(storageAlarm(800, budget)).toBe('warn');
    expect(storageAlarm(1000, budget)).toBe('stop');
    expect(() => storageAlarm(1, { dailyBytes: 0, warnAt: 0.8 })).toThrow('STORAGE_BUDGET_INVALID');
  });
});
