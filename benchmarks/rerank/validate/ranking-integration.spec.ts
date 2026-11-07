import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CASES } from '../src/cases';
import { loadVerifiedPool, pathIn, readJson, type Manifest } from '../src/io';
import { assemble, measure } from '../src/metrics';
import type { FrozenPool } from '../src/pools';
import { cohereDocuments, contextForOutcome, variantContext } from '../src/ranking';

const manifest = () => readJson<Manifest>(pathIn('frozen/manifest.json'));
const load = (id: string) => ({ c: CASES.find((x) => x.id === id)!, pool: loadVerifiedPool<FrozenPool>(id, manifest()) });
const idx = (pool: FrozenPool, id: string) => pool.candidates.findIndex((x) => x.id === id);
const orderWithFirst = (pool: FrozenPool, ...ids: string[]) => {
  const head = ids.map((id) => idx(pool, id));
  return [...head, ...pool.candidates.map((_, i) => i).filter((i) => !head.includes(i))];
};

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

const run = (c: (typeof CASES)[number], pool: FrozenPool, ctx: ReturnType<typeof variantContext>) => {
  vi.useFakeTimers(); vi.setSystemTime(Date.parse(c.instantUtc));
  const prompt = assemble(ctx);
  vi.useRealTimers();
  return { prompt, m: measure(c, pool, ctx, prompt) };
};

describe('ranking integration', () => {
  it('applies the rerank order before the eight-article cut', () => {
    // In the beyond-cap pool the council article is the oldest row, so the
    // neutral order puts it last. A reranker that ranks it first must see it
    // lead the evidence: the cut happens after its order is applied.
    const { c, pool } = load('S5-synthetic-beyond-cap');
    expect(idx(pool, 'council')).toBe(pool.candidates.length - 1);
    const other = pool.candidates.find((x) => x.id.startsWith('other-'))!.id;
    const { m } = run(c, pool, variantContext(pool, 'C', orderWithFirst(pool, other, 'council')));
    const firstTwo = m.rendered.filter((r) => r.state === 'passage').slice(0, 2).map((r) => r.id);
    expect(firstTwo).toEqual([other, 'council']);
  });

  it('orders within tiers only: a reranker cannot make a wrong-province story local', () => {
    const { c, pool } = load('S4-synthetic-wrong-province');
    const ctx = variantContext(pool, 'C', orderWithFirst(pool, 'elsewhere', 'council'));
    const elsewhere = ctx.top_articles.find((a) => a.id === 'elsewhere')!;
    expect(elsewhere.geo_focus).toBe('incidental');
    expect(elsewhere.evidence_tier).not.toBe('local');
    expect((elsewhere.excerpt ?? '').length).toBeLessThanOrEqual(400);
    const { m } = run(c, pool, ctx);
    const passages = m.rendered.filter((r) => r.state === 'passage');
    expect(passages[0]!.id, 'local tier leads despite the reranker').toBe('council');
  });

  it('falls back to exactly the D1 request when the reranker fails', () => {
    const { c, pool } = load('R1-q3r1-frozen');
    const fallback = contextForOutcome(pool, { ok: false });
    expect(fallback.used).toBe('D1_fallback');
    // Every assembly carries a fresh random nonce in its untrusted-context
    // boundary, by design. That — and nothing else — may differ.
    const NONCE = /(<<<OPENPULSE_UNTRUSTED_CONTEXT:[A-Z_]+:)[0-9a-f-]{36}(:(?:BEGIN|END)>>>)/g;
    const normalise = (p: string) => ({ text: p.replace(NONCE, '$1<nonce>$2'), nonces: (p.match(NONCE) ?? []).length });
    const a = normalise(run(c, pool, fallback.context).prompt);
    const b = normalise(run(c, pool, variantContext(pool, 'D1')).prompt);
    expect(a.nonces).toBe(2);
    expect(b.nonces).toBe(2);
    expect(a.text).toBe(b.text);
  });

  it('refuses a partial order rather than guessing', () => {
    const { pool } = load('R1-q3r1-frozen');
    expect(() => variantContext(pool, 'C', [0, 1, 2])).toThrow(/C_VARIANT_REQUIRES_FULL_ORDER/);
  });

  it('gives every variant the identical candidate list, flags and geography', () => {
    const { pool } = load('G1-gauteng-snapshot');
    const order = pool.candidates.map((_, i) => i).reverse();
    const views = [variantContext(pool, 'D0'), variantContext(pool, 'D1'), variantContext(pool, 'C', order)];
    const shape = (ctx: (typeof views)[number]) => ctx.top_articles.map((a) => [a.id, a.url, a.geo_focus, a.question_relevant]);
    expect(shape(views[1]!)).toEqual(shape(views[0]!));
    expect(shape(views[2]!)).toEqual(shape(views[0]!));
  });

  it('sends Cohere every candidate, within the byte cap, in frozen order', () => {
    const { pool } = load('R2a-wc-snapshot-0730');
    const docs = cohereDocuments(pool);
    expect(docs.texts).toHaveLength(pool.candidates.length);
    for (const t of docs.texts) expect(Buffer.byteLength(t, 'utf8')).toBeLessThanOrEqual(1_200);
    expect(docs.texts[0]!.startsWith(pool.candidates[0]!.row.title)).toBe(true);
    const h1 = idx(pool, '8a59146b-cf6e-47f8-b269-abf359be3e10');
    if (h1 >= 0) expect(docs.headlineOnly[h1]).toBe(false);   // 77 stored characters: a teaser, not empty
  });
});
