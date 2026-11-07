import { afterEach, describe, expect, it, vi } from 'vitest';
import { pathIn, writeJson } from '../src/io';
import { selectNewCases } from '../src/prospective/selection';

// PROSPECTIVE v1 — SELECTION.md §6, applied mechanically AFTER the new-case labels
// were hashed. No Cohere output is involved. Writes prospective-v1/selection-record.json only.

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('prospective v1: mechanical case selection', () => {
  it('applies S1–S5 to every frozen pool and records every inclusion and exclusion', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const record = selectNewCases((iso, fn) => { vi.useFakeTimers(); vi.setSystemTime(Date.parse(iso)); try { return fn(); } finally { vi.useRealTimers(); } });
    writeJson(pathIn('prospective-v1/selection-record.json'), record);
    expect(Object.keys(record.cases)).toHaveLength(8);
  });
});
