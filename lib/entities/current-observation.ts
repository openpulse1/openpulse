import type { DiscoveryObservation } from './observations';
import type { ObservationSource } from './surface-observations';

export function observationRecordId(observation: DiscoveryObservation): string | null {
  const match = /^([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})(?::(\d{1,7}))?$/.exec(observation.sourceRecordId);
  return match?.[1] ?? null;
}

function sameDate(left: string | null, right: string | null): boolean {
  if (left === null || right === null) return left === right;
  return Date.parse(left) === Date.parse(right);
}

/** Immutable observations remain archived; only matching current sources can supply passages. */
export function observationMatchesCurrentSource(observation: DiscoveryObservation, source: ObservationSource | null): boolean {
  if (!source || observationRecordId(observation) !== source.sourceRecordId
    || observation.sourceIdentity !== source.sourceIdentity || observation.sourceClass !== source.sourceClass
    || observation.sourceSha256 !== source.sourceSha256 || observation.sourceUrl !== source.sourceUrl
    || observation.pageStart !== source.pageStart || observation.pageEnd !== source.pageEnd
    || !sameDate(observation.publishedAt, source.publishedAt)) return false;
  const offset = observation.sourceRecordId.includes(':') ? Number(observation.sourceRecordId.split(':').at(-1)) : 0;
  const contextLength = Array.from(observation.text).length;
  return Array.from(source.text).slice(offset, offset + contextLength).join('') === observation.text;
}
