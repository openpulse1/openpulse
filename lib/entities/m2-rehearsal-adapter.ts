import { z } from 'zod';
import { CABINET_DIRECTORY_URL } from './connectors/cabinet';
import { PARLIAMENT_MEMBERS_URL } from './connectors/parliament';
import {
  cabinetLabelHold, cabinetOffice, m2Digest, M2_PUBLICATION_VERSION, m2SourceUrl, m2Timestamp, parliamentHouse,
  type M2Payload, type M2Row,
} from './m2-publication-contract';

const text = z.string().min(1).max(2000);
const reference = { sourceReference: text };
const personKey = m2Digest.nullable();
const dates = { effectiveDate: z.iso.date().nullable(), departureDate: z.iso.date().nullable() };
const rehearsalPayload = z.object({
  version: z.literal('m2-reviewed-package-v1'),
  parliament: z.object({
    source: z.object({
      sourceUrl: z.literal(PARLIAMENT_MEMBERS_URL), sourceSha256: m2Digest,
      retrievedAt: m2Timestamp, asOf: m2Timestamp, revoked: z.boolean(),
    }),
    linked: z.array(z.object({
      authorityKey: m2Digest, officialName: text, rosterName: text, house: parliamentHouse, party: text,
      matchTier: z.enum(['exact', 'A', 'B']), sourceUrl: z.literal(PARLIAMENT_MEMBERS_URL),
    })).max(1000),
    gaps: z.array(z.object({
      name: text, house: parliamentHouse, party: text, tier: z.literal('C'), sourceUrl: z.literal(PARLIAMENT_MEMBERS_URL),
    })).max(1000),
  }),
  cabinet: z.object({
    source: z.object({ url: z.literal(CABINET_DIRECTORY_URL), retrievedAt: m2Timestamp, sha256: m2Digest }),
    entries: z.array(z.object({
      name: text, personKey, matchType: z.enum(['exact', 'reviewed']).nullable(),
      listedOffice: cabinetOffice, office: cabinetOffice.nullable(), portfolio: text.nullable(),
      issue: cabinetLabelHold.nullable(), sourceUrl: z.literal(CABINET_DIRECTORY_URL), officialProfileUrl: m2SourceUrl, ...dates,
    })).max(200),
  }),
  police: z.object({
    kind: z.literal('founder_verified'), reviewedBy: z.literal('founder'),
    verifiedOn: z.iso.date(), reverifiedOn: z.iso.date().optional(), reviewDue: z.iso.date(),
    facts: z.array(z.object({
      personName: text, personKey, office: text, status: z.enum(['acting', 'suspended']), ...dates,
      supportingDocument: z.union([
        z.object({ url: m2SourceUrl, originalSha256: m2Digest, locator: text }),
        z.object({ url: m2SourceUrl, originalSha256: m2Digest, physicalPage: z.number().int().positive() })
          .transform(({ url, originalSha256, physicalPage }) => ({ url, originalSha256, locator: 'page ' + physicalPage })),
      ]).nullable(),
    })).max(50),
  }),
  madlanga: z.object({
    source: z.object({ url: z.literal('https://criminaljusticecommission.org.za/media') }),
    body: z.array(z.object({ field: text, value: text, ...reference })).max(50),
    officeHolders: z.array(z.object({ name: text, role: text, ...reference })).max(50),
    participants: z.array(z.object({ name: text, roleAsReviewed: text, ...reference })).max(200),
    matters: z.array(z.object({ title: text, reviewReference: text, authorityAnchor: z.null(), ...reference })).max(200),
    legalRepresentative: z.object(reference),
    relationships: z.array(z.object(reference)).max(100),
    disclosedWitnesses: z.array(z.object({ alias: text })).max(50),
  }),
});

const unknownDates = { effectiveDate: null, departureDate: null };
const identity = (authorityKey: string | null = null) => ({ authorityKey, canonicalId: null });
function provenance(url: string | null, locator: string | null, captureSha256: string | null = null,
  capturedAt: string | null = null, revoked = false) {
  return { source: { url, locator, captureSha256, capturedAt, revoked }, founderReview: null, dependencies: [] };
}

function reviewOnly(category: Extract<M2Row, { kind: 'review_only' }>['data']['category'],
  url: string, locator: string, referenceLabel: string): M2Row {
  return { kind: 'review_only', ...provenance(url, locator), data: { category, reference: referenceLabel } };
}

/** Audit the old envelope without upgrading draft hashes or date references into proof. */
export function adaptM2Rehearsal(value: unknown): M2Payload | null {
  const result = rehearsalPayload.safeParse(value);
  if (!result.success) return null;
  const { parliament, cabinet, police, madlanga } = result.data;
  const officialBodies = madlanga.body.filter(row => row.field === 'Official name');
  if (officialBodies.length !== 1) return null;
  const [body] = officialBodies;
  const parliamentSource = (url: string, locator: string) => provenance(url, locator,
    parliament.source.sourceSha256, parliament.source.retrievedAt, parliament.source.revoked);
  const commissionSource = (locator: string) => provenance(madlanga.source.url, locator);
  const reviewUntil = new Date(Date.parse(police.reviewDue) - 86_400_000).toISOString().slice(0, 10);

  return {
    version: M2_PUBLICATION_VERSION, canonicalSnapshotSha256: null,
    rows: [
      ...parliament.linked.map(({ authorityKey, sourceUrl, ...data }): M2Row => ({
        kind: 'roster_link', ...parliamentSource(sourceUrl, data.officialName), data: { ...data, identity: identity(authorityKey) },
      })),
      ...parliament.gaps.map(({ sourceUrl, ...data }): M2Row => ({
        kind: 'roster_gap', ...parliamentSource(sourceUrl, data.name), data,
      })),
      ...cabinet.entries.map(({ personKey, issue, officialProfileUrl, sourceUrl, ...data }): M2Row => ({
        kind: 'cabinet_entry', ...provenance(sourceUrl, officialProfileUrl, cabinet.source.sha256, cabinet.source.retrievedAt),
        data: { ...data, parliamentKey: personKey, hold: issue },
      })),
      ...police.facts.map(({ personKey, supportingDocument, ...data }): M2Row => ({
        kind: 'office_fact',
        ...provenance(supportingDocument?.url ?? null,
          supportingDocument?.locator ?? null, supportingDocument?.originalSha256),
        data: { ...data, identity: identity(personKey), verifiedOn: police.verifiedOn,
          ...(police.reverifiedOn ? { reverifiedOn: police.reverifiedOn } : {}), reviewUntil },
      })),
      { kind: 'commission_body', ...commissionSource(body.sourceReference), data: { name: body.value, identity: identity() } },
      ...madlanga.officeHolders.map((row): M2Row => ({
        kind: 'commission_office_holder', ...commissionSource(row.sourceReference),
        data: { name: row.name, role: row.role, identity: identity(), body: null, ...unknownDates },
      })),
      ...madlanga.participants.map((row): M2Row => ({
        kind: 'commission_participant', ...commissionSource(row.sourceReference),
        data: { name: row.name, roleAsStated: row.roleAsReviewed, identity: identity(), body: null },
      })),
      ...madlanga.matters.map((row): M2Row => ({
        kind: 'matter_candidate', ...commissionSource(row.sourceReference),
        data: { title: row.title, reviewReference: row.reviewReference, body: null, canonicalId: null, anchor: row.authorityAnchor },
      })),
      ...madlanga.body.filter(row => row !== body).map(row =>
        reviewOnly('commission_detail', madlanga.source.url, row.sourceReference, row.field)),
      reviewOnly('legal_representative', madlanga.source.url, madlanga.legalRepresentative.sourceReference, 'legal representative'),
      ...madlanga.relationships.map((row, index) =>
        reviewOnly('relationship', madlanga.source.url, row.sourceReference, `relationship ${index + 1}`)),
      ...madlanga.disclosedWitnesses.map(row =>
        reviewOnly('witness_alias', madlanga.source.url, row.alias, row.alias)),
    ],
  };
}
