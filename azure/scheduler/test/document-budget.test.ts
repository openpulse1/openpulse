import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reserveDocumentBudget, validateBudget, type BudgetStore, type DocumentBudget } from '../src/lib/document-budget.js';

const now = () => new Date('2026-10-12T12:00:00Z');
const first = 'a'.repeat(64);
const second = 'b'.repeat(64);
function fixture(baselineMicros = 25_064_500) {
  let ledger: DocumentBudget = { version: 1, month: '2026-10', baselineMicros, reservations: {} };
  let revision = 0;
  const store: BudgetStore = {
    read: async () => ({ ledger: structuredClone(ledger), etag: String(revision) }),
    replace: async (_month, next, etag) => {
      if (etag !== String(revision)) return false;
      ledger = structuredClone(next); revision++; return true;
    },
  };
  return { store, ledger: () => ledger };
}

test('counts historical usage plus reservations and refuses the next page at the ceiling', async () => {
  const f = fixture(99_990_000);
  await reserveDocumentBudget(f.store, first, 'prebuilt-layout', 1, now);
  await assert.rejects(reserveDocumentBudget(f.store, second, 'prebuilt-read', 1, now), /EXHAUSTED/);
  assert.deepEqual(f.ledger().reservations, { [first]: 10_000 });
});

test('concurrent distinct jobs cannot both spend the remaining allowance', async () => {
  const f = fixture(99_990_000);
  const results = await Promise.allSettled([first, second].map(id => reserveDocumentBudget(f.store, id, 'prebuilt-layout', 1, now)));
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(Object.keys(f.ledger().reservations).length, 1);
});

test('concurrent replay reserves once and changed costs are refused', async () => {
  const f = fixture();
  await Promise.all([1, 2, 3].map(() => reserveDocumentBudget(f.store, first, 'prebuilt-read', 20, now)));
  assert.deepEqual(f.ledger().reservations, { [first]: 30_000 });
  await assert.rejects(reserveDocumentBudget(f.store, first, 'prebuilt-layout', 20, now), /CONFLICT/);
});

test('unavailable ledger, corrupt ledger and unsupported model fail closed', async () => {
  const f = fixture();
  f.store.read = async () => { throw new Error('unavailable'); };
  await assert.rejects(reserveDocumentBudget(f.store, first, 'prebuilt-read', 1, now), /unavailable/);
  for (const value of [null, {}, { ...fixture().ledger(), baselineMicros: -1 },
    { ...fixture().ledger(), reservations: { bad: 10 } }, { ...fixture().ledger(), month: '2026-09' }]) {
    assert.throws(() => validateBudget(value, '2026-10'), /INVALID/);
  }
  await assert.rejects(reserveDocumentBudget(f.store, first, 'toString' as 'prebuilt-read', 1, now), /INVALID/);
});

test('month rollover after durable reservation refuses submission without releasing money', async () => {
  const f = fixture();
  let reads = 0;
  await assert.rejects(reserveDocumentBudget(f.store, first, 'prebuilt-read', 1,
    () => new Date(++reads < 3 ? '2026-10-31T23:59:59Z' : '2026-11-01T00:00:00Z')), /MONTH_CHANGED/);
  assert.deepEqual(f.ledger().reservations, { [first]: 1500 });
});

test('endless concurrent edits exhaust a bounded retry count', async () => {
  const f = fixture();
  let writes = 0;
  f.store.replace = async () => { writes++; return false; };
  await assert.rejects(reserveDocumentBudget(f.store, first, 'prebuilt-read', 1, now), /BUSY/);
  assert.equal(writes, 12);
});
