import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { rerank, TokenBudget } from '@/lib/knowledge/rerank';

const rows = Array.from({ length: 51 }, (_, i) => ({
  id: '00000000-0000-4000-8000-' + String(i).padStart(12, '0'),
  source_title: 'private heading', content: 'private passage ' + i + 'x'.repeat(3100),
  parent_document_id: String(Math.floor(i / 2)),
}));
const send = vi.fn();
const token = vi.fn(async () => 'private-token');
const run = (options: Partial<Parameters<typeof rerank>[2]> = {}, n = 3) =>
  rerank('private question', rows.slice(0, n), { mode: 'batch', token, ...options });
const response = (scores: number[]) => Response.json({
  answers: Object.fromEntries(scores.map((noul, i) => ['p' + String(i + 1).padStart(2, '0'), { noul }])),
  usage: { input_tokens: 23 },
});
beforeEach(() => {
  vi.stubEnv('KNOWLEDGE_DECISION_API_KEY', undefined);
  vi.stubGlobal('fetch', send);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  send.mockImplementation(async () => response([0.2, 0.9, 0.2]));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  send.mockReset();
  token.mockClear();
});
it('uses one batch-v1 request, stable ties and text-free telemetry', async () => {
  const result = await run();
  expect(result.rows).toEqual([rows[1], rows[0], rows[2]]);
  expect(send).toHaveBeenCalledTimes(1);
  const payload = JSON.parse(send.mock.calls[0][1].body);
  expect(payload.model).toBe('Decision-1.1');
  expect(payload.state.passages.p01.text).toHaveLength(3000);
  expect(payload.questions.p03.type).toBe('noul');
  expect(send.mock.calls[0][1].headers.Authorization).toBe('Bearer private-token');
  expect(result.log).toMatchObject({ probabilities: [0.2, 0.9, 0.2], tokens: 23, fallback: null });
  expect(JSON.stringify(vi.mocked(console.log).mock.calls)).not.toContain('private');
});
it('limits batches to 20 and uses the explicit key without token discovery', async () => {
  vi.stubEnv('KNOWLEDGE_DECISION_API_KEY', 'private-key');
  send.mockResolvedValueOnce(response(Array(20).fill(0)));
  expect((await run({}, 51)).rows).toHaveLength(20);
  expect(token).not.toHaveBeenCalled();
  expect(send.mock.calls[0][1].headers['api-key']).toBe('private-key');
  expect(JSON.stringify(vi.mocked(console.log).mock.calls)).not.toContain('private');
});
it('limits pairwise to fifty with eight concurrent requests', async () => {
  let active = 0, peak = 0;
  send.mockImplementation(async () => {
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active--;
    return Response.json({ answers: { relevant: { noul: 0.1 } }, usage: { input_tokens: 5 } });
  });
  const result = await run({ mode: 'pairwise' }, 51);
  expect(result.rows).toEqual(rows.slice(0, 50));
  expect(result.log).toMatchObject({ tokens: 250, calls: 50 });
  expect(peak).toBe(8);
});
it('applies a document cap, floor and optional minimum', async () => {
  expect((await run({ perDocument: 1 })).rows).toEqual([rows[1], rows[2]]);
  expect((await run({ floor: 0.9 })).rows).toEqual([rows[1]]);
  expect((await run({ floor: 1 })).rows).toEqual([]);
  expect((await run({ floor: 1, keepAtLeastOne: true })).rows).toEqual([rows[1]]);
});
it.each([429, 500, 503])('retries %i just once', async status => {
  send.mockResolvedValueOnce(new Response(null, { status }));
  expect((await run()).rows[0]).toBe(rows[1]);
  expect(send).toHaveBeenCalledTimes(2);
  send.mockImplementation(async () => new Response(null, { status }));
  expect((await run()).rows).toEqual(rows.slice(0, 3));
  expect(send).toHaveBeenCalledTimes(4);
});
it('does not retry auth errors or leak provider details', async () => {
  send.mockResolvedValueOnce(new Response('private error', { status: 403 }));
  expect((await run()).log.fallback).toBe('auth');
  expect(send).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(vi.mocked(console.log).mock.calls)).not.toContain('private');
});
it('falls back for partial, invalid and malformed scores', async () => {
  for (const bad of [response([1]), response([0, 1, 2]), new Response('private')]) {
    send.mockResolvedValueOnce(bad);
    const result = await run({ floor: 1 });
    expect(result.log.fallback).toBe('malformed');
    expect(result.rows).toEqual(rows.slice(0, 3));
  }
});
it('shares the deadline across attempts even if fetch ignores abort', async () => {
  vi.useFakeTimers();
  send.mockImplementationOnce(() => new Promise(resolve => setTimeout(() => resolve(new Response(null, { status: 429 })), 2000)))
    .mockImplementationOnce(() => new Promise(() => {}));
  const pending = run();
  await vi.advanceTimersByTimeAsync(2500);
  const result = await pending;
  expect(result.log.fallback).toBe('timeout');
  expect(result.rows).toEqual(rows.slice(0, 3));
  expect(send.mock.calls[1][1].signal.aborted).toBe(true);
});
it('reserves the retry before dispatch and stops at the cap', async () => {
  send.mockResolvedValueOnce(new Response(null, { status: 429 }));
  const result = await run({ budget: new TokenBudget(13000) });
  expect(result.log.fallback).toBe('token_cap');
  expect(send).toHaveBeenCalledTimes(1);
});
