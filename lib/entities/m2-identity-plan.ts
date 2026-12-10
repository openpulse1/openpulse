import { normalizeEntityName } from '@/lib/ai/entity-name-matcher';
import type { z } from 'zod';
import type { m2IdentityReuseDecision, M2CanonicalSnapshot, M2Row } from './m2-publication-contract';
import { proposeCanonicalId, publicationValueHash } from './publication-package';
import { m2PersonNameCandidate } from './m2-person-name';

type Entity = M2CanonicalSnapshot['entities'][number];
type RosterRow = Extract<M2Row, { kind: 'roster_link' }>;
type RoleSubject = { row: Extract<M2Row, { kind: 'office_fact' | 'commission_office_holder' | 'commission_participant' }>;
  index: number; name: string; authorityKey: string | null };
export type M2ReuseDecision = z.infer<typeof m2IdentityReuseDecision>;

const names = (entity: Entity) => [entity.name, ...entity.aliases].map(normalizeEntityName);
export const rosterNameMatches = (row: RosterRow, entity: Entity) => [row.data.officialName, row.data.rosterName]
  .some(name => [entity.name, ...entity.aliases].some(other => m2PersonNameCandidate(name, other)));

export function legacyRosterTargets(row: RosterRow, snapshot: M2CanonicalSnapshot) {
  const { authorityKey } = row.data.identity;
  if (!authorityKey || snapshot.entities.some(entity => entity.authorityKeys.includes(authorityKey))) return [];
  return snapshot.entities.filter(entity => entity.type === 'person' && entity.authorityKeys.length === 0 && rosterNameMatches(row, entity));
}

export function identityPlan(rows: M2Row[], snapshot: M2CanonicalSnapshot, claimHash: (row: M2Row) => string) {
  const censusNames = new Map<string, Set<string>>();
  for (const entity of snapshot.entities) {
    for (const name of names(entity)) {
      const ids = censusNames.get(name) ?? new Set<string>();
      ids.add(entity.id);
      censusNames.set(name, ids);
    }
  }
  const roster = rows.filter(row => row.kind === 'roster_link');
  const rosterByName = Map.groupBy(roster.flatMap(row => [
    { name: normalizeEntityName(row.data.officialName), row }, { name: normalizeEntityName(row.data.rosterName), row },
  ]), item => item.name);
  const roles = rows.flatMap<RoleSubject>((row, index) => {
    if (row.kind === 'office_fact') return [{ row, index, name: row.data.personName, authorityKey: row.data.identity.authorityKey }];
    if (row.kind === 'commission_office_holder' || row.kind === 'commission_participant') {
      return [{ row, index, name: row.data.name, authorityKey: row.data.identity.authorityKey }];
    }
    return [];
  });
  const rolesByName = Map.groupBy(roles, row => normalizeEntityName(row.name));
  const occupiedIds = new Set(snapshot.entities.map(entity => entity.id));
  const occupiedRosterIds = new Set(roster.flatMap(row => row.data.identity.authorityKey
    ? [proposeCanonicalId(row.data.identity.authorityKey)] : []));
  const reuse = roster.flatMap(row => {
    const { authorityKey } = row.data.identity;
    if (!authorityKey) return [];
    return legacyRosterTargets(row, snapshot).map(entity => ({
      name: row.data.officialName, entityName: entity.name, entityId: entity.id,
      basis: names(entity).some(name => m2PersonNameCandidate(row.data.officialName, name)) ? 'official_name' : 'roster_name',
      authorityKey, claimSha256: claimHash(row),
    }));
  });
  const people = roles.map(item => {
    const { row, index, name, authorityKey } = item;
    const normalized = normalizeEntityName(name);
    const canonicalCandidates = [...(censusNames.get(normalized) ?? [])];
    const relatedRoster = new Set((rosterByName.get(normalized) ?? []).map(item => item.row));
    const matchingRoster = authorityKey && roster.find(entry => entry.data.identity.authorityKey === authorityKey);
    const alreadyBound = authorityKey && snapshot.entities.some(entity => entity.authorityKeys.includes(authorityKey));
    const claimSha256 = claimHash(row);
    const id = proposeCanonicalId(authorityKey ?? publicationValueHash(['m2-unregistered-person', claimSha256]));
    const codes: string[] = [];
    if (canonicalCandidates.length || alreadyBound || row.data.identity.canonicalId) codes.push('CANONICAL_REVIEW_REQUIRED');
    if (relatedRoster.size && !matchingRoster) codes.push('POSSIBLE_ROSTER_MATCH');
    if ((rolesByName.get(normalized)?.length ?? 0) > 1 && !authorityKey) codes.push('MULTIPLE_CLAIMS_SAME_NAME');
    if (!normalized || occupiedIds.has(id) || (occupiedRosterIds.has(id) && !matchingRoster)) codes.push('PROPOSED_ID_COLLISION');
    return { rowNumber: index + 1, kind: row.kind, name, claimSha256, authorityKey,
      proposedId: codes.length ? null : id, sharedRosterAuthority: matchingRoster ? authorityKey : null,
      canonicalCandidates, codes };
  });
  const proposalsById = Map.groupBy(people.filter(person => person.proposedId), person => person.proposedId);
  for (const [id, proposals] of proposalsById) {
    if (!id || proposals.length === 1 || (proposals[0].authorityKey && proposals.every(item => item.authorityKey === proposals[0].authorityKey))) continue;
    for (const proposal of proposals) {
      proposal.proposedId = null;
      proposal.codes.push('PROPOSED_ID_COLLISION');
    }
  }
  return { reuse, people };
}
