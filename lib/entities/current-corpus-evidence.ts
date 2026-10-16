import type { SupabaseClient } from '@supabase/supabase-js';
import { CORPUS_COLUMNS, CORPUS_SOURCES, corpusSourceFor } from './corpus-discovery';
import { observationMatchesCurrentSource, observationRecordId } from './current-observation';
import type { DiscoveryObservation } from './observations';

/** Source validation uses at most one indexed read per source table, with cancellation throughout. */
export async function currentObservations(db: SupabaseClient, observations: DiscoveryObservation[], signal?: AbortSignal): Promise<Set<string>> {
  const results = await Promise.all(CORPUS_SOURCES.map(async table => {
    const candidates = observations.filter(observation => observation.sourceIdentity === table);
    const ids = [...new Set(candidates.map(observationRecordId).filter((id): id is string => id !== null))];
    if (!ids.length) return [];
    signal?.throwIfAborted();
    let request = db.from(table).select(CORPUS_COLUMNS[table]).in('id', ids).limit(ids.length);
    if (signal) request = request.abortSignal(signal);
    const { data, error } = await request;
    signal?.throwIfAborted();
    if (error) throw new Error('CONNECTION_SOURCE_READ_FAILED', { cause: error });
    const sources = new Map((data ?? []).map(raw => {
      const row = raw as unknown as Record<string, unknown>;
      return [String(row.id), corpusSourceFor(table, row)] as const;
    }));
    return candidates.filter(observation => observationMatchesCurrentSource(observation,
      sources.get(observationRecordId(observation)!) ?? null)).map(observation => observation.id);
  }));
  return new Set(results.flat());
}

