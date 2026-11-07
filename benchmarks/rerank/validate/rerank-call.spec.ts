import { describe, expect, it } from 'vitest';
import { SpendLedger } from '../src/billing';
import { rerankOnce, validateResponse } from '../src/rerank';
import { offlineTransport } from '../src/transport';
import { awsError, fakeAws, rankedBody } from './fake-aws';

const docs = ['alpha', 'beta', 'gamma'];
const call = (handler: Parameters<typeof offlineTransport>[0], ledger = new SpendLedger(null, 50), deadlineMs = 1_000) =>
  rerankOnce({ transport: offlineTransport(handler), ledger, caseId: 'case', repetition: 1, query: 'q', documents: docs, deadlineMs });

describe('a rerank attempt', () => {
  it('returns the order by descending relevance and records the reservation', async () => {
    const { handler, calls } = fakeAws(() => ({ status: 200, body: rankedBody([2, 0, 1]) }));
    const ledger = new SpendLedger(null, 50);
    const out = await call(handler, ledger);
    expect(out).toMatchObject({ ok: true, order: [2, 0, 1], boundUnits: 1, sent: true });
    expect(calls).toHaveLength(1);
    expect(ledger.snapshot.reserved_units).toBe(1);
    expect(ledger.snapshot.entries.at(-1)!.outcome).toBe('sent_ok');
  });

  it.each([
    [403, 'AccessDeniedException', 'access_denied', true],
    [404, 'ResourceNotFoundException', 'not_found', true],
    [400, 'ValidationException', 'validation_error', true],
    [429, 'ThrottlingException', 'throttled', false],
    [400, 'ServiceQuotaExceededException', 'throttled', false],
    [500, 'InternalServerException', 'service_error', false],
    [502, 'BadGatewayException', 'service_error', false],
  ])('maps HTTP %i %s to %s through the real SDK, without retrying', async (status, type, reason, stops) => {
    const { handler, calls } = fakeAws(() => awsError(status, type));
    const ledger = new SpendLedger(null, 50);
    const out = await call(handler, ledger);
    expect(out).toMatchObject({ ok: false, reason, sent: true });
    expect(calls, 'SDK retries are disabled: one attempt only').toHaveLength(1);
    expect(ledger.snapshot.reserved_units, 'a failed attempt is still counted').toBe(1);
    expect(ledger.snapshot.stopped).toBe(stops);
  });

  it('times out at the deadline when the handler honours abort', async () => {
    const { handler } = fakeAws(() => ({ status: 200, body: rankedBody([0, 1, 2]) }), 'honour-abort');
    const ledger = new SpendLedger(null, 50);
    const started = Date.now();
    const out = await call(handler, ledger, 60);
    expect(out).toMatchObject({ ok: false, reason: 'timeout', sent: true });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(ledger.snapshot.entries.at(-1)!.outcome).toBe('sent_timeout');
    expect(ledger.snapshot.reserved_units).toBe(1);
  });

  it('still settles at the deadline when the handler ignores abort', async () => {
    const { handler } = fakeAws(() => ({ status: 200, body: rankedBody([0, 1, 2]) }), 'ignore-abort');
    const started = Date.now();
    const out = await call(handler, new SpendLedger(null, 50), 60);
    expect(out).toMatchObject({ ok: false, reason: 'timeout' });
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('refuses to send once the cap would be exceeded', async () => {
    const { handler, calls } = fakeAws(() => ({ status: 200, body: rankedBody([0, 1, 2]) }));
    const ledger = new SpendLedger(null, 1);
    expect((await call(handler, ledger)).ok).toBe(true);
    const second = await call(handler, ledger);
    expect(second).toMatchObject({ ok: false, reason: 'spend_cap', sent: false });
    expect(calls).toHaveLength(1);
  });

  it('sends nothing further after a stopping error', async () => {
    const denied = fakeAws(() => awsError(403, 'AccessDeniedException'));
    const ledger = new SpendLedger(null, 50);
    await call(denied.handler, ledger);
    const next = fakeAws(() => ({ status: 200, body: rankedBody([0, 1, 2]) }));
    const out = await call(next.handler, ledger);
    expect(out).toMatchObject({ ok: false, reason: 'ledger_stopped', sent: false });
    expect(next.calls).toHaveLength(0);
  });

  it('refuses an invalid request without reserving or sending', async () => {
    const { handler, calls } = fakeAws(() => ({ status: 200, body: rankedBody([0]) }));
    const ledger = new SpendLedger(null, 50);
    const out = await rerankOnce({ transport: offlineTransport(handler), ledger, caseId: 'c', repetition: 1, query: '', documents: ['a'], deadlineMs: 100 });
    expect(out).toMatchObject({ ok: false, reason: 'request_invalid', sent: false, boundUnits: 0 });
    expect(calls).toHaveLength(0);
    expect(ledger.snapshot.reserved_units).toBe(0);
  });
});

describe('response validation', () => {
  it.each([
    [{ results: [{ index: 0, relevanceScore: 0.9 }, { index: 1, relevanceScore: 0.5 }] }, 'results 2 != documents 3'],
    [{ results: [{ index: 0, relevanceScore: 0.9 }, { index: 0, relevanceScore: 0.5 }, { index: 2, relevanceScore: 0.1 }] }, 'duplicate index 0'],
    [{ results: [{ index: 3, relevanceScore: 0.9 }, { index: 1, relevanceScore: 0.5 }, { index: 2, relevanceScore: 0.1 }] }, 'index out of range: 3'],
    [{ results: [{ index: 0, relevanceScore: Number.NaN }, { index: 1, relevanceScore: 0.5 }, { index: 2, relevanceScore: 0.1 }] }, 'non-finite score at index 0'],
    [{ results: rankedBody([0, 1, 2]).results, nextToken: 'more' }, 'paginated response'],
    [{}, 'results missing'],
  ])('rejects a malformed response (%#)', (body, detail) => {
    const checked = validateResponse(body as never, 3);
    expect(checked.ok).toBe(false);
    expect((checked as { detail: string }).detail).toContain(detail);
  });

  it('falls back through rerankOnce on a malformed response, and counts the attempt', async () => {
    const { handler } = fakeAws(() => ({ status: 200, body: { results: [{ index: 0, relevanceScore: 1 }] } }));
    const ledger = new SpendLedger(null, 50);
    const out = await call(handler, ledger);
    expect(out).toMatchObject({ ok: false, reason: 'malformed_response', sent: true });
    expect(ledger.snapshot.reserved_units).toBe(1);
  });
});
