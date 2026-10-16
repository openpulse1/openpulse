import { createHash } from 'node:crypto';
import type { createDecisionClient, DecisionQuestion } from './decision-client';

type Client = ReturnType<typeof createDecisionClient>;
type Assessment = Awaited<ReturnType<Client['assess']>>;

/** Background-only assessments; cached scores never substitute for current source verification. */
export function createDecisionAssessor(client: Client, options: {
  concurrency?: number; maxEntries?: number; ttlMs?: number; now?: () => number;
} = {}) {
  const concurrency = options.concurrency ?? 2;
  const maxEntries = options.maxEntries ?? 256;
  const ttlMs = options.ttlMs ?? 300000;
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 4
    || !Number.isInteger(maxEntries) || maxEntries < 1 || maxEntries > 1000
    || !Number.isInteger(ttlMs) || ttlMs < 1 || ttlMs > 3600000) throw new Error('INVALID_ASSESSOR_LIMITS');
  const now = options.now ?? Date.now;
  const cache = new Map<string, { expires: number; value: Assessment }>();
  const pending = new Map<string, Promise<Assessment>>();
  let active = 0;
  const waiting: Array<() => void> = [];
  async function run(state: string, question: DecisionQuestion): Promise<Assessment> {
    if (active >= concurrency) await new Promise<void>(resolve => waiting.push(resolve));
    else active++;
    try { return await client.assess(state, question); }
    finally {
      const next = waiting.shift();
      if (next) next(); else active--;
    }
  }
  return {
    async assess(state: string, question: DecisionQuestion, evidenceVersion: string): Promise<Assessment> {
      if (!/^[a-f0-9]{64}$/.test(evidenceVersion)) throw new Error('INVALID_EVIDENCE_VERSION');
      // Freeze caller inputs before queuing; changed rubric or evidence creates a different key.
      const frozen = structuredClone(question);
      const serialized = JSON.stringify({ state, question: frozen, evidenceVersion });
      if (Buffer.byteLength(serialized) > 14000) throw new Error('DECISION_INPUT_TOO_LARGE');
      const key = createHash('sha256').update(serialized).digest('hex');
      const cached = cache.get(key);
      if (cached && now() < cached.expires) return structuredClone(cached.value);
      cache.delete(key);
      let work = pending.get(key);
      if (!work) {
        if (pending.size >= maxEntries) throw new Error('DECISION_QUEUE_FULL');
        work = run(state, frozen).then(value => {
          if (cache.size >= maxEntries) cache.delete(cache.keys().next().value!);
          cache.set(key, { expires: now() + ttlMs, value: structuredClone(value) });
          return value;
        }).finally(() => pending.delete(key));
        pending.set(key, work);
      }
      return structuredClone(await work);
    },
  };
}
