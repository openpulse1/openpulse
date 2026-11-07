import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { boundSearchUnits, SpendLedger, unitsToUsd } from '../src/billing';

describe('billing bound', () => {
  it('counts the query inside every chunk and never uses characters/4', () => {
    // 100-byte query leaves 500 - 100 - 16 = 384 bytes of document per chunk.
    const q = 'q'.repeat(100);
    expect(boundSearchUnits(q, ['d'.repeat(384)]).perDocumentChunks).toEqual([1]);
    expect(boundSearchUnits(q, ['d'.repeat(385)]).perDocumentChunks).toEqual([2]);
    // A characters/4 estimate would call 1,200 characters 300 tokens and one chunk.
    expect(boundSearchUnits(q, ['d'.repeat(1_200)]).perDocumentChunks).toEqual([4]);
  });

  it('bounds multibyte text by bytes, not characters', () => {
    expect(boundSearchUnits('q', ['’'.repeat(200)]).perDocumentChunks).toEqual([2]);   // 600 bytes
  });

  it('bills a query per hundred chunks', () => {
    expect(boundSearchUnits('q', Array.from({ length: 100 }, () => 'd')).units).toBe(1);
    expect(boundSearchUnits('q', Array.from({ length: 101 }, () => 'd')).units).toBe(2);
    expect(boundSearchUnits('q'.repeat(100), Array.from({ length: 60 }, () => 'd'.repeat(1_200))).units).toBe(3);
  });

  it('refuses a query that leaves no room for document text', () => {
    expect(() => boundSearchUnits('q'.repeat(484), ['d'])).toThrow(/BILLING_BOUND_UNDEFINED/);
  });

  it('prices units at the published rate', () => {
    expect(unitsToUsd(500)).toBeCloseTo(1, 9);
    expect(unitsToUsd(3)).toBeCloseTo(0.006, 9);
  });
});

describe('spend ledger', () => {
  const tmp = () => join(mkdtempSync(join(tmpdir(), 'rerank-ledger-')), 'ledger.json');

  it('reserves before sending, never releases, and refuses past the cap', () => {
    const ledger = new SpendLedger(null, 5);
    expect(ledger.reserve('a', 1, 3)).toBe(true);
    ledger.settle('a', 1, 3, 'sent_error', 'failed, still counted');
    expect(ledger.remainingUnits).toBe(2);
    expect(ledger.reserve('a', 2, 3)).toBe(false);
    expect(ledger.snapshot.entries.at(-1)!.outcome).toBe('refused_cap');
    expect(ledger.reserve('a', 3, 2)).toBe(true);
    expect(ledger.remainingUnits).toBe(0);
  });

  it('persists reservations and stops across sessions', () => {
    const path = tmp();
    const first = new SpendLedger(path, 10);
    first.reserve('a', 1, 4);
    first.stop('access_denied on a#1');
    const second = new SpendLedger(path, 50);
    expect(second.snapshot.reserved_units).toBe(4);
    expect(second.snapshot.stopped).toBe(true);
    expect(second.reserve('b', 1, 1)).toBe(false);
    expect(second.snapshot.entries.at(-1)!.outcome).toBe('refused_stop');
  });

  it('lets a later session raise its cap after calibration, but never total spend past the hard maximum', () => {
    const path = tmp();
    const calibration = new SpendLedger(path, 2);
    expect(calibration.reserve('R1', 1, 2)).toBe(true);
    const full = new SpendLedger(path, 140);
    expect(full.snapshot.reserved_units).toBe(2);
    expect(full.remainingUnits).toBe(138);
    expect(() => new SpendLedger(path, 1)).toThrow(/LEDGER_CAP_BELOW_RESERVED/);
    const last = new SpendLedger(path, 500);
    expect(last.reserve('x', 1, 498)).toBe(true);
    expect(last.reserve('x', 2, 1)).toBe(false);   // 500 reserved in total: nothing more, in any session
    expect(() => new SpendLedger(path, 501)).toThrow(/LEDGER_CAP_ABOVE_HARD_MAX/);
  });

  it('rejects caps above the hard maximum', () => {
    expect(() => new SpendLedger(null, 501)).toThrow(/LEDGER_CAP_ABOVE_HARD_MAX/);
    expect(() => new SpendLedger(null, 0)).toThrow(/LEDGER_CAP_INVALID/);
  });
});
