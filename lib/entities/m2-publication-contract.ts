import { z } from 'zod';
import { CABINET_DIRECTORY_URL } from './connectors/cabinet';
import { PARLIAMENT_MEMBERS_URL } from './connectors/parliament';

export const M2_PUBLICATION_VERSION = 'entity-publication-m2-v1';
export const m2Digest = z.string().regex(/^[a-f0-9]{64}$/u);
export const m2Timestamp = z.iso.datetime({ offset: true });
const day = z.iso.date();
const label = z.string().min(1).max(256).refine(value => value.trim().length > 0);
export const m2SourceUrl = z.url({ protocol: /^https$/u }).max(2048).refine(value => {
  if (!value.startsWith('https://') || !URL.canParse(value)) return false;
  const { username, password, port, hash } = new URL(value);
  return !username && !password && !port && !hash;
});
export const cabinetOffice = z.enum(['president', 'deputy_president', 'minister', 'deputy_minister']);
export const cabinetLabelHold = z.enum(['PORTFOLIO_MISSING', 'OFFICE_CONFLICT']);
const cabinetLabelFields = { office: cabinetOffice, portfolio: label.nullable() };
export const parliamentHouse = z.enum(['National Assembly', 'National Council of Provinces']);
const officeStatus = z.enum(['acting', 'suspended', 'in_office', 'ended']);
const entityType = z.enum(['person', 'institution', 'organization', 'matter', 'company', 'political_party', 'industry', 'context']);
export const m2CanonicalId = z.uuid().refine(value => value === value.toLowerCase());
const identity = z.strictObject({ authorityKey: m2Digest.nullable(), canonicalId: m2CanonicalId.nullable() });
const term = { effectiveDate: day.nullable(), departureDate: day.nullable() };
const source = z.strictObject({
  url: m2SourceUrl.nullable(), captureSha256: m2Digest.nullable(),
  // A date on the document or its review does not establish capture time.
  capturedAt: m2Timestamp.nullable(), locator: label.nullable(), revoked: z.boolean(),
});
const review = z.strictObject({ decisionSha256: m2Digest, reviewedOn: day });
const versionRef = z.strictObject({ recordKey: m2Digest, versionSha256: m2Digest });
const common = { source, founderReview: review.nullable(), dependencies: z.array(versionRef).max(50) };

export const m2BatchKind = z.enum(['CARRY_FORWARD', 'EXACT_ROSTER', 'CABINET', 'DIRECTORY_DEPARTURES']);
export const m2ProclamationReceipt = z.strictObject({
  reference: label, url: m2SourceUrl, captureSha256: m2Digest, capturedAt: m2Timestamp,
});

export const m2MatterAnchor = z.strictObject({
  issuingAuthority: label, jurisdiction: label, recordType: label, reference: z.string().min(1).max(300),
});

export const m2RowSchema = z.discriminatedUnion('kind', [
  z.strictObject({ ...common, kind: z.literal('roster_link'), data: z.strictObject({
    identity, officialName: label, rosterName: label, house: parliamentHouse, party: label,
    matchTier: z.enum(['exact', 'A', 'B']),
  }) }),
  z.strictObject({ ...common, kind: z.literal('roster_gap'), data: z.strictObject({
    name: label, house: parliamentHouse, party: label, tier: z.literal('C').nullable(),
  }) }),
  z.strictObject({ ...common, kind: z.literal('roster_departure'), data: z.strictObject({
    authorityKey: m2Digest, officialName: label, house: parliamentHouse, party: label,
    status: z.literal('left_directory'),
    lastPresent: z.strictObject({ captureSha256: m2Digest, capturedAt: m2Timestamp }),
  }) }),
  z.strictObject({ ...common, kind: z.literal('cabinet_entry'), data: z.strictObject({
    name: label, parliamentKey: m2Digest.nullable(), matchType: z.enum(['exact', 'reviewed', 'founder']).nullable(),
    canonicalId: m2CanonicalId.optional(),
    listedOffice: cabinetOffice, office: cabinetOffice.nullable(), portfolio: label.nullable(),
    hold: cabinetLabelHold.nullable(), founderLabel: z.strictObject(cabinetLabelFields).optional(), ...term,
  }) }),
  z.strictObject({ ...common, kind: z.literal('institution_head'), data: z.strictObject({
    bodyKey: z.enum(['ipid', 'siu', 'npa', 'public-protector', 'agsa', 'iec', 'saps']),
    headTitle: label, identity: z.union([
      z.strictObject({ canonicalId: m2CanonicalId, authorityKey: z.null() }),
      z.strictObject({ canonicalId: z.null(), authorityKey: m2Digest }),
    ]),
    personName: label, status: z.enum(['substantive', 'acting']), ...term, verifiedOn: day, reviewUntil: day,
  }) }),
  z.strictObject({ ...common, kind: z.literal('office_fact'), data: z.strictObject({
    identity, personName: label, office: label, status: officeStatus, ...term, verifiedOn: day, reverifiedOn: day.optional(), reviewUntil: day,
  }) }),
  z.strictObject({ ...common, kind: z.literal('commission_body'), data: z.strictObject({
    identity, name: label, proclamationChain: z.strictObject({
      captured: z.array(m2ProclamationReceipt).min(1).max(10), cited: z.array(label).max(10),
    }).optional(),
  }) }),
  z.strictObject({ ...common, kind: z.literal('commission_office_holder'), data: z.strictObject({
    identity, body: m2CanonicalId.nullable(), name: label, role: label, ...term,
  }) }),
  z.strictObject({ ...common, kind: z.literal('commission_participant'), data: z.strictObject({
    identity, body: m2CanonicalId.nullable(), name: label, roleAsStated: label,
  }) }),
  z.strictObject({ ...common, kind: z.literal('matter_candidate'), data: z.strictObject({
    title: label, reviewReference: label, body: m2CanonicalId.nullable(), canonicalId: m2CanonicalId.nullable(),
    anchor: m2MatterAnchor.nullable(), hold: z.literal('LOCATION_UNRESOLVED').optional(),
  }) }),
  z.strictObject({ ...common, kind: z.literal('correction'), data: z.discriminatedUnion('action', [
    z.strictObject({ action: z.literal('retract'), target: versionRef, reason: label }),
    z.strictObject({ action: z.literal('supersede'), target: versionRef, reason: label, replacementClaimSha256: m2Digest }),
  ]) }),
  z.strictObject({ ...common, kind: z.literal('review_only'), data: z.strictObject({
    category: z.enum(['commission_detail', 'legal_representative', 'relationship', 'witness_alias']), reference: label,
  }) }),
]);

export const m2PayloadSchema = z.strictObject({
  version: z.literal(M2_PUBLICATION_VERSION), canonicalSnapshotSha256: m2Digest.nullable(),
  rows: z.array(m2RowSchema).min(1).max(2000),
});
const envelope = { packageSha256: m2Digest, payload: z.unknown() };
export const m2EnvelopeSchema = z.object(envelope);
export const m2StrictEnvelopeSchema = z.strictObject(envelope);
export type M2Row = z.infer<typeof m2RowSchema>;
export type M2Payload = z.infer<typeof m2PayloadSchema>;

export const m2CanonicalSnapshot = z.strictObject({
  entities: z.array(z.strictObject({
    id: m2CanonicalId, name: label, type: entityType,
    // Include aliases and name surfaces as well as canonical names.
    aliases: z.array(label).max(200), authorityKeys: z.array(m2Digest).max(50),
  })).max(10000),
  anchors: z.array(m2MatterAnchor.extend({ canonicalId: m2CanonicalId })).max(10000),
  revisions: z.array(versionRef).max(20000),
});

export const m2IdentityReuseDecision = z.strictObject({
  reviewedBy: z.literal('founder'), reviewedOn: day, authorityKey: m2Digest, entityId: m2CanonicalId,
  claimSha256: m2Digest, canonicalSnapshotSha256: m2Digest,
});

const cabinetReview = {
  profile: m2SourceUrl, claimSha256: m2Digest, reviewedBy: z.literal('founder'), reviewedOn: day,
};
export const m2CabinetIdentityDecision = z.discriminatedUnion('kind', [
  z.strictObject({ ...cabinetReview, kind: z.literal('member'), authorityKey: m2Digest }),
  z.strictObject({ ...cabinetReview, kind: z.literal('non_member'), entityId: m2CanonicalId, canonicalSnapshotSha256: m2Digest }),
  z.strictObject({ ...cabinetReview, kind: z.literal('new_person'), proposedId: m2CanonicalId, canonicalSnapshotSha256: m2Digest }),
]);
export const m2CabinetLabelDecision = z.strictObject({ ...cabinetReview, ...cabinetLabelFields });
export type M2CabinetLabelDecision = z.infer<typeof m2CabinetLabelDecision>;
export type M2CabinetIdentityDecision = z.infer<typeof m2CabinetIdentityDecision>;
export type M2CabinetRow = Extract<M2Row, { kind: 'cabinet_entry' }>;

export const m2PersonIdentityDecision = z.strictObject({
  kind: z.enum(['new_person', 'existing_person', 'roster_member']),
  sourceClaimSha256: m2Digest, claimSha256: m2Digest, canonicalSnapshotSha256: m2Digest,
  reviewedBy: z.literal('founder'), reviewedOn: day, identity,
  // Only for new institution heads. Every census candidate needs an individual explanation.
  distinctFrom: z.array(z.strictObject({ canonicalId: m2CanonicalId, reason: label })).min(1).max(50).optional(),
});
export type M2PersonIdentityDecision = z.infer<typeof m2PersonIdentityDecision>;

export const m2ValidationEvidence = z.strictObject({
  canonical: m2CanonicalSnapshot.nullable(),
  // The package cannot attest to its own captures, claims or review decisions.
  captures: z.array(z.strictObject({
    url: m2SourceUrl, captureSha256: m2Digest, capturedAt: m2Timestamp, revoked: z.boolean(),
    kind: z.enum(['directory', 'official_record', 'authoritative_matter_anchor']),
    claims: z.array(m2Digest).max(2000),
  })).max(1000),
  identityReuse: z.array(m2IdentityReuseDecision).max(1000).optional(),
  founderDecisions: z.array(z.strictObject({
    decisionSha256: m2Digest, reviewedOn: day, claimSha256: m2Digest,
    batch: z.strictObject({ kind: m2BatchKind, listSha256: m2Digest }).optional(),
    cabinetIdentity: m2CabinetIdentityDecision.optional(),
    cabinetLabel: m2CabinetLabelDecision.optional(),
    personIdentity: m2PersonIdentityDecision.optional(),
  })).max(2000),
});
export type M2ValidationEvidence = z.infer<typeof m2ValidationEvidence>;
export type M2CanonicalSnapshot = z.infer<typeof m2CanonicalSnapshot>;

export function rosterSourceUrl(kind: M2Row['kind']) {
  if (kind === 'roster_link' || kind === 'roster_gap' || kind === 'roster_departure') return PARLIAMENT_MEMBERS_URL;
  if (kind === 'cabinet_entry') return CABINET_DIRECTORY_URL;
  return null;
}
