import { Readable } from 'node:stream';
import type { OfflineHandler } from '../src/transport';

export type Captured = { method: string; hostname: string; path: string; headers: Record<string, string>; body: string };
type Reply = { status: number; headers?: Record<string, string>; body: unknown };

function bodyText(body: unknown): string {
  if (typeof body === 'string') return body;
  if (body instanceof Uint8Array) return Buffer.from(body).toString('utf8');
  return String(body ?? '');
}

/**
 * A Smithy request handler that records what the real SDK would have sent and
 * answers locally. It never opens a socket. `mode` controls deadline behaviour:
 *   'respond'      reply immediately
 *   'honour-abort' wait until aborted, then reject as the SDK's handler would
 *   'ignore-abort' never settle, ignoring the abort signal entirely
 */
export function fakeAws(reply: (req: Captured) => Reply, mode: 'respond' | 'honour-abort' | 'ignore-abort' = 'respond') {
  const calls: Captured[] = [];
  const handler: OfflineHandler = {
    async handle(request, options) {
      const captured = { method: request.method, hostname: request.hostname, path: request.path, headers: { ...request.headers }, body: bodyText(request.body) };
      calls.push(captured);
      if (mode === 'ignore-abort') return new Promise(() => undefined);
      if (mode === 'honour-abort') {
        return new Promise((_, reject) => {
          options?.abortSignal?.addEventListener('abort', () => reject(Object.assign(new Error('Request aborted'), { name: 'AbortError' })));
        });
      }
      const r = reply(captured);
      return {
        response: {
          statusCode: r.status,
          headers: { 'content-type': 'application/json', ...(r.headers ?? {}) },
          body: Readable.from([Buffer.from(JSON.stringify(r.body))]),
        },
      };
    },
  };
  return { handler, calls };
}

/** A successful Rerank body that ranks documents in the given order. */
export const rankedBody = (order: number[]) => ({
  results: order.map((index, position) => ({ index, relevanceScore: 1 - position / (order.length + 1) })),
});

/** An AWS REST-JSON error as the service returns it. */
export const awsError = (status: number, type: string, message = 'offline fixture'): Reply => ({
  status, headers: { 'x-amzn-errortype': type }, body: { message },
});
