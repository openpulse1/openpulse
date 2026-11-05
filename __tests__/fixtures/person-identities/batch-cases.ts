import { normalizeEntityName } from '@/lib/ai/entity-name-matcher';
import { sha256 } from '@/lib/entities/discovery';
import { assessRetainedPersonEvidence } from '@/lib/entities/person-research';
import { preparePersonIdentityArchive, type PersonCanonical, type PersonIdentityArchive } from '@/lib/entities/person-identity';
import { buildPersonCollection } from '@/lib/entities/connectors/people';
import { personIdentityFixture } from './cases';

export function syntheticPersonRows(batch: 'A' | 'B'): PersonCanonical[] {
  return Array.from({ length: 50 }, (_, index) => ({
    id: `${batch === 'A' ? 'a7100000' : 'b7100000'}-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
    name: index === 0 ? (batch === 'A' ? 'Alex Ndlovu' : 'Alexandra Ndlovu')
      : index === 1 ? 'Sam Mokoena' : `Taskone ${batch} Person${String(index + 1).padStart(2, '0')}`,
    type: 'person', metadata: { syntheticTask: 'phase37-task1', batch },
  }));
}
export function syntheticPersonAlias(batch: 'A' | 'B', index: number): string {
  if (index === 0) return batch === 'A' ? 'Alexandra Ndlovu' : 'Alexandra B Ndlovu';
  if (index === 1) return `Sam ${batch} Mokoena`;
  return `Reviewed ${batch} Member${String(index + 1).padStart(2, '0')}`;
}
function forms(row: PersonCanonical): string[] {
  return [row.name, ...(Array.isArray(row.metadata?.aliases)
    ? row.metadata.aliases.filter((alias): alias is string => typeof alias === 'string') : [])].map(normalizeEntityName);
}

/** Frozen synthetic correspondence controls. No URL is fetched and no real person is accepted. */
export function syntheticPersonBatch(batch: 'A' | 'B', census: PersonCanonical[], now: number,
  expectedRevisions: ReadonlyMap<string, string> = new Map()) {
  const people = syntheticPersonRows(batch).map((canonical, index) => {
    const person = structuredClone(personIdentityFixture(now).archive.people[0]);
    const alias = syntheticPersonAlias(batch, index), anchor = `RiverWatch ${batch} member ${index + 1}`;
    person.entity.canonical_name = canonical.name;
    person.entity.canonical_id = canonical.id;
    person.entity.candidate_id = sha256('synthetic-task1:' + canonical.id);
    person.entity.claims = [{ kind: 'identity', value: canonical.name, valid_from: null, valid_to: null,
      source_ids: person.sources.map(row => row.source.source_id) }];
    for (const [sourceIndex, retained] of person.sources.entries()) {
      const text = `${canonical.name} works with ${anchor} and is also identified as ${alias}. Source control ${sourceIndex + 1}.`;
      retained.raw = `<html><body><p>${text}</p></body></html>`;
      retained.text = text;
      retained.source.raw_sha256 = sha256(retained.raw);
      retained.source.text_sha256 = sha256(text);
      retained.source.requested_url += `-${canonical.id}`;
      retained.source.final_url = retained.source.requested_url;
      person.entity.checks[sourceIndex].passages = [{ quote: text }];
    }
    const ids = person.sources.map(row => row.source.source_id);
    person.review.canonicalId = canonical.id;
    person.review.expected = census.find(row => row.id === canonical.id) ?? null;
    person.review.expectedPublicationRevision = expectedRevisions.get(canonical.id) ?? null;
    person.review.anchors = [{ value: anchor, sourceIds: ids }];
    person.review.aliases = [{ value: alias, sourceIds: ids.slice(0, 2) }];
    const acceptedForms = [canonical.name, alias].map(normalizeEntityName);
    person.review.distinctFrom = census.filter(row => row.id !== canonical.id && forms(row).some(name => acceptedForms.includes(name)));
    person.review.candidateSha256 = assessRetainedPersonEvidence(person.entity, person.sources, now).candidateSha256;
    return person;
  });
  const archive: PersonIdentityArchive = { version: 'person-identity-archive-v1', people };
  preparePersonIdentityArchive(archive, census, now);
  return { archive, collection: buildPersonCollection(archive, now) };
}
