import { upload, UUID, type SearchWriter } from './index-search';
import type { IndexStore, Row, State } from './index-store';

export type Mode = 'sync' | 'reconcile' | 'rebuild';
const age = (time: string | null) => time ? Math.max(0, Math.floor((Date.now() - Date.parse(time)) / 1000)) : 0;

function nextPageKey(page: Row[], after: string | null) {
  let previous = after ?? '';
  for (const { id } of page) {
    if (!UUID.test(id) || id <= previous) throw new Error('INDEX_PAGE_ORDER');
    previous = id;
  }
  return previous;
}

async function databaseIds(db: IndexStore) {
  const ids = new Set<string>();
  let after: string | null = null;
  for (let i = 0; i < 1000; i++) {
    const page = await db.page(after, true);
    if (!page.length) return ids;
    after = nextPageKey(page, after);
    for (const row of page) ids.add(row.id);
  }
  throw new Error('DATABASE_SCAN_LIMIT');
}

async function difference(db: IndexStore, search: SearchWriter) {
  const expected = await databaseIds(db);
  const actual = await search.ids();
  const missing = [...expected].filter(id => !actual.has(id));
  const orphans = [...actual].filter(id => !expected.has(id));
  return { missing, orphans, count: missing.length + orphans.length };
}

export async function runIndex(db: IndexStore, search: SearchWriter, state: State,
  mode: Mode, deadline: number, after: string | null = null) {
  const stats = { batches: 0, upserts: 0, deletes: 0, missing: 0, orphans: 0,
    diff_count: state.diff_count, diff_age_seconds: age(state.diff_since), lag_seconds: 0 };
  let cursor = state.cursor;
  const timeLeft = () => Date.now() < deadline - 30_000;

  async function write(actions: Row[]) {
    stats.batches += await search.write(actions);
    const deletes = actions.filter(a => a['@search.action'] === 'delete').length;
    stats.deletes += deletes;
    stats.upserts += actions.length - deletes;
  }

  // Always re-read current eligibility, including for tombstones and apparent
  // orphans. A reinsert wins, and rejection or a removed embedding deletes.
  async function refresh(ids: string[]) {
    for (let i = 0; i < ids.length; i += 100) {
      const keys = ids.slice(i, i + 100);
      const rows = new Map((await db.lookup(keys)).map(r => [r.id, r]));
      await write(keys.map(id => {
        const row = rows.get(id);
        return row ? upload(row) : { id, '@search.action': 'delete' };
      }));
    }
  }

  async function sync() {
    for (let i = 0; i < 100 && timeLeft(); i++) {
      const changes = await db.changes(cursor, 100);
      if (!changes.length) return;
      const seq = changes[changes.length - 1].seq;
      if (!Number.isSafeInteger(seq) || seq <= cursor) throw new Error('INDEX_SEQUENCE');
      await refresh([...new Set(changes.map(c => c.chunk_id))]);
      await db.checkpoint(seq, null);
      cursor = seq;
    }
  }

  async function reconcile() {
    const diff = await difference(db, search);
    stats.missing = diff.missing.length;
    stats.orphans = diff.orphans.length;
    // Persist a detected gap even when the subsequent repair fails.
    await db.checkpoint(null, diff.count);
    const ids = [...diff.missing, ...diff.orphans];
    for (let i = 0; i < ids.length && timeLeft(); i += 100) await refresh(ids.slice(i, i + 100));
    stats.diff_count = diff.count;
    if (diff.count && timeLeft()) {
      stats.diff_count = (await difference(db, search)).count;
      await db.checkpoint(null, stats.diff_count);
    }
    if (!stats.diff_count) stats.diff_age_seconds = 0;
  }

  async function rebuild() {
    for (let i = 0; i < 500 && timeLeft(); i++) {
      const page = await db.page(after, false);
      if (!page.length) return null;
      const key = nextPageKey(page, after);
      await write(page.map(upload));
      after = key;
    }
    if (!after) throw new Error('INDEX_TIMEOUT');
    return after;
  }

  let next: string | null = null;
  if (mode === 'sync') await sync();
  if (mode === 'reconcile') await reconcile();
  if (mode === 'rebuild') next = await rebuild();
  const [pending] = await db.changes(cursor, 1);
  stats.lag_seconds = age(pending?.at ?? null);
  const incomplete = next || (mode === 'sync' && pending) || (mode === 'reconcile' && stats.diff_count);
  const pruned = mode === 'reconcile' && !incomplete && timeLeft() ? await db.prune() : 0;
  return { ...stats, pruned, health: incomplete ? 'warning' : 'healthy', next_after: next };
}
