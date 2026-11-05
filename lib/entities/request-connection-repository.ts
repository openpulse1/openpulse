import type { SupabaseClient } from '@supabase/supabase-js';
import type { ConnectionRepository } from './connections';
import { createConnectionRepository } from './connection-repository';
import { createEntityEvidenceRepository } from './repository';

/** Start one fresh evidence read while the dashboard loads its other metrics. */
export function createRequestConnectionRepository(db: SupabaseClient, entityIds: string[]): ConnectionRepository {
  const ids = [...new Set(entityIds)].slice(0, 10);
  const repository = createEntityEvidenceRepository(db);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  const ready = repository.prefetchQuery('', controller.signal, ids)
    .then(() => repository.connectionReader()).finally(() => clearTimeout(timer));
  // Observe eager failures until lookup awaits the same rejected promise and propagates its cause.
  ready.catch(() => undefined);
  return {
    ...createConnectionRepository(db),
    async lookupEntityEvidence(entityId, limit, cursor, options) {
      if (!ids.includes(entityId)) throw new Error('ENTITY_NOT_IN_REQUEST');
      const signal = options?.signal;
      signal?.throwIfAborted();
      let abort: (() => void) | undefined;
      try {
        const reader = await (signal ? Promise.race([ready, new Promise<null>(resolve => {
          abort = () => resolve(null);
          signal.addEventListener('abort', abort, { once: true });
        })]) : ready);
        signal?.throwIfAborted();
        if (!reader) throw new Error('QUERY_CONTEXT_UNAVAILABLE');
        return await reader.lookupEntityEvidence(entityId, limit, cursor, options);
      } finally { if (abort) signal?.removeEventListener('abort', abort); }
    },
  };
}
