import { createObservation, observationInputSchema, stageObservations, type DiscoveryStagingClient, type ObservationInput } from './observations';
import { sha256 } from './discovery';

export type ObservationSource = Omit<ObservationInput,
  'name' | 'start' | 'end' | 'contentSha256' | 'extractionVersion'>;

const WORD = /[\p{L}\p{M}\p{N}_]/u;

function touchesWord(before: string | undefined, after: string | undefined) {
  return Boolean((before && WORD.test(before)) || (after && WORD.test(after)));
}

/** Retain literal extracted names without asserting which identity they describe. */
export function observeExtractedNames(source: ObservationSource, names: readonly string[]) {
  if (names.length > 500 || source.text.length > 1_000_000) throw new Error('DISCOVERY_INPUT_TOO_LARGE');
  const contentSha256 = sha256(source.text);
  const observations = new Map<string, ReturnType<typeof createObservation>>();
  for (const name of new Set(names.map(value => value.trim()))) {
    if (!name || name.length > 256) continue;
    let cursor = 0;
    while (cursor < source.text.length) {
      const offset = source.text.indexOf(name, cursor);
      if (offset < 0) break;
      cursor = offset + name.length;
      const before = Array.from(source.text.slice(0, offset));
      const after = Array.from(source.text.slice(cursor, cursor + 2))[0];
      if (touchesWord(before[before.length - 1], after)) continue;
      const row = createObservation({ ...source, contentSha256, name,
        start: before.length, end: before.length + Array.from(name).length,
        extractionVersion: 'literal-extracted-names-v1' });
      observations.set(row.id, row);
      if (observations.size > 500) throw new Error('DISCOVERY_OBSERVATIONS_TOO_LARGE');
    }
  }
  return [...observations.values()];
}

export async function stageExtractedNames(db: DiscoveryStagingClient, source: ObservationSource, names: readonly string[]) {
  const rows = observeExtractedNames(source, names);
  return stageObservations(db, rows.map(row => observationInputSchema.strip().parse(row)));
}
