import { normalizeEntityName } from '@/lib/ai/entity-name-matcher';
import { z } from 'zod';
import type { m2CarryForwardReport } from './m2-carry-forward';
import type { refreshM2Directories } from './m2-directory-refresh';
import { m2ProclamationReceipt, type M2CanonicalSnapshot, type M2Row } from './m2-publication-contract';
import { authorityKey } from './discovery';
import { proposeCanonicalId, publicationValueHash } from './publication-package';

export const m2MatterProposal = z.strictObject({
  matter: z.string().regex(/^MM(?:[1-9]|1[0-3])$/u), title: z.string().min(1),
  proposed_anchor_type: z.string().min(1), proposed_anchor: z.string().min(1), official_source_candidate: z.string().min(1),
  source_held_locally: z.string(), founder_verdict: z.string(), notes: z.string(),
});
export const m2CommissionInput = z.strictObject({
  proclamations: z.array(m2ProclamationReceipt).length(4), matters: z.array(m2MatterProposal).length(13),
});
export type M2CommissionInput = z.infer<typeof m2CommissionInput>;
type CarryForward = ReturnType<typeof m2CarryForwardReport>;
type Refresh = ReturnType<typeof refreshM2Directories>;

export function planDepartures(report: CarryForward) {
  const removed = new Set(report.membershipDrift.filter(row => row.before && !row.after).map(row => row.authorityKey));
  const rows = new Map<string, Extract<M2Row, { kind: 'roster_departure' }>>();
  for (const change of report.changes) {
    const before = change.before?.row;
    const after = change.after?.row;
    if (before?.kind !== 'roster_link' || after?.kind !== 'roster_gap' || after.data.tier !== null) continue;
    const { identity, officialName, house, party } = before.data;
    const { capturedAt, captureSha256 } = before.source;
    if (!identity.authorityKey || !removed.has(identity.authorityKey) || !capturedAt || !captureSha256 || before.source.revoked || after.source.revoked) continue;
    rows.set(change.after!.claimSha256, { kind: 'roster_departure', source: after.source, founderReview: null, dependencies: [],
      data: { authorityKey: identity.authorityKey, officialName, house, party, status: 'left_directory',
        lastPresent: { capturedAt, captureSha256 } } });
  }
  return rows;
}

export const commissionAuthorityKey = authorityKey('za-presidential-proclamations', 'R269/2025');
const proclamationOrder = ['R269/2025', '298/2025', '312/2026', '320/2026', '330/2026', '352/2026'] as const;
export const commissionMatterAnchor = {
  issuingAuthority: 'president of the republic of south africa', jurisdiction: 'south africa',
  recordType: 'commission terms of reference', reference: 'Proclamation R.269 of 2025, Gazette 53048',
};

export function commissionRows(rows: M2Row[], source: M2CommissionInput) {
  const input = m2CommissionInput.parse(source);
  const refs = input.proclamations.map(row => row.reference);
  if (refs.join(',') !== 'R269/2025,320/2026,330/2026,352/2026') throw new Error('M2_PROCLAMATION_CHAIN_INVALID');
  const proposed = new Map(input.matters.map(row => [row.matter, row]));
  if (proposed.size !== 13 || !proposed.get('MM2')?.founder_verdict.toLowerCase().includes('unsure')) {
    throw new Error('M2_MATTER_PROPOSALS_INVALID');
  }
  const actual = rows.filter(row => row.kind === 'matter_candidate').map(row => row.data.reviewReference);
  if (actual.length !== 13 || new Set(actual).size !== 13 || actual.some(ref => !proposed.has(ref))) {
    throw new Error('M2_MATTER_PROPOSALS_MISMATCH');
  }
  const [{ url, captureSha256, capturedAt }] = input.proclamations;
  const capture = { url, captureSha256, capturedAt, locator: 'Proclamation R.269 of 2025, Gazette 53048', revoked: false };
  const commissionId = proposeCanonicalId(commissionAuthorityKey);
  return rows.map((row): M2Row => {
    if (row.kind === 'commission_body') return { ...row, source: capture, data: { ...row.data,
      identity: { authorityKey: commissionAuthorityKey, canonicalId: null },
      proclamationChain: { captured: input.proclamations, cited: proclamationOrder.filter(ref => !refs.includes(ref)) },
    } };
    if (row.kind !== 'matter_candidate') return row;
    if (row.data.reviewReference === 'MM1') return { ...row, source: capture,
      data: { ...row.data, body: commissionId, anchor: commissionMatterAnchor } };
    if (row.data.reviewReference === 'MM2') return { ...row, data: { ...row.data, anchor: null, hold: 'LOCATION_UNRESOLVED' } };
    return row;
  });
}

// Hints only. A shared surname and given-name token (including a clear shared
// prefix) can prevent a duplicate proposal but cannot establish a binding.
function possibleNameVariant(name: string, other: string) {
  if (!name || !other) return false;
  if (name === other) return true;
  const left = name.split(' ');
  const right = other.split(' ');
  return left.at(-1) === right.at(-1) && left.slice(0, -1).some(part => right.slice(0, -1).some(candidate =>
    part === candidate || (part.length >= 4 && candidate.length >= 4 && part.slice(0, 4) === candidate.slice(0, 4))));
}

export function cabinetGapPlans(rows: M2Row[], census: M2CanonicalSnapshot, occupiedPlans: string[]) {
  const roster = rows.filter(row => row.kind === 'roster_link');
  const occupied = new Set([...census.entities.map(row => row.id), ...occupiedPlans, ...roster.flatMap(row =>
    row.data.identity.authorityKey ? [proposeCanonicalId(row.data.identity.authorityKey)] : [])]);
  const relatedPeople = rows.flatMap(row => {
    if (row.kind === 'office_fact') return [row.data.personName];
    if (row.kind === 'commission_office_holder' || row.kind === 'commission_participant') return [row.data.name];
    return [];
  });
  const gaps = rows.filter(row => row.kind === 'cabinet_entry').filter(row => !row.data.parliamentKey);
  const nameCounts = Map.groupBy(gaps, row => normalizeEntityName(row.data.name));
  const proposedProfiles = new Set<string>();
  const plans = gaps.map(row => {
    const name = normalizeEntityName(row.data.name);
    const matches = (value: string) => possibleNameVariant(name, normalizeEntityName(value));
    const canonicalCandidates = census.entities.filter(entity => [entity.name, ...entity.aliases].some(matches))
      .map(({ id, name, type }) => ({ id, name, type }));
    const rosterCandidates = roster.filter(candidate => [candidate.data.officialName, candidate.data.rosterName].some(matches))
      .map(candidate => ({ name: candidate.data.officialName, rosterName: candidate.data.rosterName,
        authorityKey: candidate.data.identity.authorityKey }));
    const roleCandidates = [...new Set(relatedPeople.filter(matches))];
    const candidateId = proposeCanonicalId(publicationValueHash(['m2-cabinet-profile', row.source.locator]));
    const codes = [];
    if (canonicalCandidates.length) codes.push('CANONICAL_REVIEW_REQUIRED');
    if (rosterCandidates.length) codes.push('POSSIBLE_ROSTER_MATCH');
    if (roleCandidates.length) codes.push('POSSIBLE_ROLE_IDENTITY_MATCH');
    if ((nameCounts.get(name)?.length ?? 0) !== 1) codes.push('MULTIPLE_CLAIMS_SAME_NAME');
    if (!name || !row.source.locator || occupied.has(candidateId)) codes.push('PROPOSED_ID_COLLISION');
    if (!codes.length) {
      if (proposedProfiles.has(candidateId)) throw new Error('M2_CABINET_DUPLICATE_PROPOSAL');
      proposedProfiles.add(candidateId);
    }
    return { name: row.data.name, profile: row.source.locator, canonicalCandidates, rosterCandidates, roleCandidates,
      proposedId: codes.length ? null : candidateId, codes };
  });
  return plans;
}

export function cabinetLabelReviews(rows: M2Row[], refresh: Refresh) {
  return rows.flatMap(row => {
    if (row.kind !== 'cabinet_entry' || !row.data.hold) return [];
    const original = refresh.afterCabinetByLocator.get(row.source.locator ?? '');
    if (!original || original.issue !== row.data.hold) throw new Error('M2_CABINET_LABEL_PROOF_MISMATCH');
    return [{ row, exactNameLabel: original.sourceName, exactOfficeLabel: original.organisationText }];
  });
}
