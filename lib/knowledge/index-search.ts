import type { Row } from './index-store';

export const INDEX = /^kc-v[1-9]\d{0,5}$/;
export const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const api = '2026-04-01';

export function upload(row: Row) {
  const embedding = typeof row.embedding === 'string' ? JSON.parse(row.embedding) : row.embedding;
  if (!Array.isArray(embedding) || embedding.length !== 1536 || !embedding.every(Number.isFinite)) {
    throw new Error('INDEX_VECTOR');
  }
  return { ...row, '@search.action': 'upload', embedding,
    source_provenance: row.source_provenance == null ? null : JSON.stringify(row.source_provenance) };
}

export function searchWriter(index: string, token: string, send: typeof fetch) {
  if (!INDEX.test(index) || !token.trim()) throw new Error('INDEX_AUTH');
  async function post(path: string, body: string) {
    const response = await send(`https://srch-openpulse-prod.search.windows.net/indexes/${index}/docs/${path}?api-version=${api}`, {
      method: 'POST', redirect: 'error', cache: 'no-store', body,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    });
    if (!response.ok) throw new Error('INDEX_HTTP');
    const result = await response.json();
    if (!Array.isArray(result?.value)) throw new Error('INDEX_RESPONSE');
    return result;
  }
  async function batch(actions: Row[]) {
    const pending = new Set(actions.map(a => a.id));
    const result = await post('index', JSON.stringify({ value: actions }));
    // HTTP 207 and even malformed success responses must not advance a cursor.
    for (const item of result.value) {
      if (item.status !== true || !pending.delete(item.key)) throw new Error('INDEX_PARTIAL');
    }
    if (pending.size) throw new Error('INDEX_INCOMPLETE');
  }
  return {
    async write(actions: Row[]) {
      let bytes = 0;
      let batches = 0;
      let page: Row[] = [];
      for (const action of actions) {
        const size = Buffer.byteLength(JSON.stringify(action)) + 1;
        if (!UUID.test(action.id) || size > 15_000_000) throw new Error('INDEX_ACTION');
        if (page.length === 1000 || bytes + size > 15_000_000) {
          await batch(page);
          batches++;
          page = [];
          bytes = 0;
        }
        page.push(action);
        bytes += size;
      }
      if (page.length) { await batch(page); batches++; }
      return batches;
    },
    async ids() {
      // Search does not support range comparisons on string keys. Use a
      // deterministic sort and fail before repair if the skip limit is reached.
      const ids = new Set<string>();
      let previous = '';
      while (ids.size <= 100_000) {
        const result = await post('search', JSON.stringify({
          search: '*', select: 'id', orderby: 'id asc', top: 1000, skip: ids.size,
        }));
        if (!result.value.length) return ids;
        for (const { id } of result.value) {
          if (!UUID.test(id) || id <= previous) throw new Error('INDEX_ORDER');
          ids.add(id);
          previous = id;
        }
      }
      throw new Error('INDEX_SCAN_LIMIT');
    },
  };
}
export type SearchWriter = ReturnType<typeof searchWriter>;
