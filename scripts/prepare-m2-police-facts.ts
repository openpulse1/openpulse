import { POLICE_OFFICE_REVIEW } from '../lib/entities/connectors/police-office';
import {
  M2_PUBLICATION_VERSION, m2CanonicalSnapshot, m2PayloadSchema, m2ValidationEvidence,
  type M2CanonicalSnapshot, type M2Payload, type M2Row, type M2ValidationEvidence,
} from '../lib/entities/m2-publication-contract';
import { m2ClaimHash, validateM2Publication } from '../lib/entities/m2-publication-validator';
import { publicationValueHash } from '../lib/entities/publication-package';
import { stableJson } from '../lib/entities/discovery';
import { ipidReport, type PoliceCapture } from './capture-m2-police-facts';

export const policeParent = {
  admissionSha256: '62d18ab4a702a35e56801816268bfd91a8edcb6759e238b793b72288f62d47b4',
  packageSha256: '01922a5a3ba629b445ec1e81886d84b5119d7a4341f840217d6327192e51b4b8',
  rows: 546,
} as const;
const reviewedOn = '2026-12-11';
type OfficeRow = Extract<M2Row, { kind: 'office_fact' }>;
type Decision = M2ValidationEvidence['founderDecisions'][number];
type Capture = M2ValidationEvidence['captures'][number];

function approvedCapture(row: OfficeRow, capture: PoliceCapture) {
  if (capture.kind !== row.data.status || !row.source.captureSha256 || capture.sha256 !== row.source.captureSha256) {
    throw new Error('M2_POLICE_CAPTURE_CLAIM_MISMATCH');
  }
  const capturedOn = new Date(Date.parse(capture.capturedAt) + 7_200_000).toISOString().slice(0, 10);
  if (capturedOn !== reviewedOn) throw new Error('M2_POLICE_FRESH_CAPTURE_REQUIRED');
  if (capture.kind === 'acting') {
    if (capture.url !== ipidReport.url || capture.locator !== ipidReport.locator
      || capture.documentDate !== ipidReport.documentDate || capture.sha256 !== ipidReport.sha256) {
      throw new Error('M2_POLICE_IPID_SOURCE_MISMATCH');
    }
  } else {
    const source = POLICE_OFFICE_REVIEW.facts.find(fact => fact.status === 'suspended')?.supportingDocument;
    if (!source || ![new URL(source.url).origin, new URL(ipidReport.url).origin].includes(new URL(capture.url).origin)
      || capture.documentDate !== source.publicationDate || capture.sha256 !== source.originalSha256
      || capture.locator !== 'Media advisory, PDF page ' + source.physicalPage) {
      throw new Error('M2_POLICE_SUSPENSION_SOURCE_MISMATCH');
    }
  }
  return { url: capture.url, locator: capture.locator, captureSha256: capture.sha256, capturedAt: capture.capturedAt, revoked: false };
}

function rebindOfficeDecision(original: OfficeRow, row: OfficeRow, decision: Decision | undefined, censusSha256: string) {
  if (!original.founderReview || !decision || decision.claimSha256 !== m2ClaimHash(original)
    || decision.reviewedOn !== original.founderReview.reviewedOn
    || decision.batch || decision.cabinetIdentity || decision.cabinetLabel) throw new Error('M2_POLICE_PARENT_APPROVAL_MISMATCH');
  const claimSha256 = m2ClaimHash(row);
  const body = { claimSha256, reviewedOn,
    ...(decision.personIdentity ? { personIdentity: { ...decision.personIdentity, claimSha256,
      canonicalSnapshotSha256: censusSha256 } } : {}) };
  return { ...body, decisionSha256: publicationValueHash(body) };
}

export function prepareM2PoliceFacts(input: {
  admission: M2Payload;
  parentBatch: M2Payload;
  parentEvidence: M2ValidationEvidence;
  canonical: M2CanonicalSnapshot;
  captures: PoliceCapture[];
  checkedAt: string;
  /** Admit only the rows that pass, as the first M2 batch did; refused rows stay held. */
  passingOnly?: boolean;
}) {
  const { admission, parentBatch, parentEvidence, captures, checkedAt } = input;
  if (publicationValueHash(admission) !== policeParent.admissionSha256
    || publicationValueHash(parentBatch) !== policeParent.packageSha256 || parentBatch.rows.length !== policeParent.rows) {
    throw new Error('M2_POLICE_PARENT_PACKAGE_MISMATCH');
  }
  const canonical = m2CanonicalSnapshot.parse(input.canonical);
  const revisions = new Set(canonical.revisions.map(row => row.versionSha256));
  if (revisions.size !== policeParent.rows || canonical.revisions.length !== policeParent.rows
    || parentBatch.rows.some(row => !revisions.has(m2ClaimHash(row)))) throw new Error('M2_POLICE_PARENT_CENSUS_MISMATCH');
  const canonicalSnapshotSha256 = publicationValueHash(canonical);
  const sourceRows = admission.rows.filter((row): row is OfficeRow => row.kind === 'office_fact');
  const byStatus = new Map(captures.map(capture => [capture.kind, capture]));
  if (sourceRows.length !== 2 || new Set(sourceRows.map(row => row.data.status)).size !== 2 || byStatus.size !== captures.length) {
    throw new Error('M2_POLICE_EXPECTED_TWO_FACTS');
  }
  const decisions = new Map(parentEvidence.founderDecisions.map(decision => [decision.decisionSha256, decision]));
  const founderDecisions: Decision[] = [];
  const captureReceipts: Capture[] = [];
  const rows = sourceRows.map(original => {
    if (original.data.status !== 'acting' && original.data.status !== 'suspended') throw new Error('M2_POLICE_UNEXPECTED_OFFICE_STATUS');
    const fact = POLICE_OFFICE_REVIEW.facts.find(item => item.status === original.data.status);
    if (!fact || fact.personName !== original.data.personName || fact.office !== original.data.office) {
      throw new Error('M2_POLICE_REVIEWED_FACT_MISMATCH');
    }
    const capture = byStatus.get(original.data.status);
    const row = { ...original, data: { ...original.data, reverifiedOn: reviewedOn },
      source: capture ? approvedCapture(original, capture) : original.source };
    const decision = rebindOfficeDecision(original, row, decisions.get(original.founderReview?.decisionSha256 ?? ''), canonicalSnapshotSha256);
    founderDecisions.push(decision);
    if (capture) captureReceipts.push({ url: capture.url, captureSha256: capture.sha256, capturedAt: capture.capturedAt,
      revoked: false, kind: 'official_record', claims: [decision.claimSha256] });
    return { ...row, founderReview: { decisionSha256: decision.decisionSha256, reviewedOn } };
  });
  const version = M2_PUBLICATION_VERSION;
  const payload = m2PayloadSchema.parse({ version, canonicalSnapshotSha256, rows });
  const packageSha256 = publicationValueHash(payload);
  const validation = m2ValidationEvidence.parse({ canonical, founderDecisions, captures: captureReceipts });
  const audit = validateM2Publication({ payload, packageSha256 }, { expectedPackageSha256: packageSha256, checkedAt, evidence: validation });
  if (audit.code) throw new Error(audit.code);
  if (input.passingOnly && !audit.code && audit.refused > 0 && audit.passed > 0) {
    const kept = new Set(audit.rows.filter(r => r.verdict === 'pass').map(r => r.claimSha256));
    const subRows = rows.filter(row => kept.has(m2ClaimHash(row)));
    const subPayload = m2PayloadSchema.parse({ version, canonicalSnapshotSha256, rows: subRows });
    const subSha256 = publicationValueHash(subPayload);
    const subValidation = m2ValidationEvidence.parse({ canonical,
      founderDecisions: founderDecisions.filter(d => kept.has(d.claimSha256)),
      captures: captureReceipts.filter(c => c.claims.every(claim => kept.has(claim))) });
    const subAudit = validateM2Publication({ payload: subPayload, packageSha256: subSha256 },
      { expectedPackageSha256: subSha256, checkedAt, evidence: subValidation });
    if (subAudit.code || subAudit.refused !== 0 || subAudit.passed !== subRows.length) throw new Error('M2_POLICE_SUBSET_NOT_CLEAN');
    const subEvidence = { validation: subValidation, matterSources: {} };
    return { payload: subPayload, packageSha256: subSha256, audit: subAudit, request: {
      manifest: { version, packageSha256: subSha256, parentPackageSha256: policeParent.packageSha256, evidenceSha256: publicationValueHash(subEvidence) },
      package_json: stableJson(subPayload), evidence_json: stableJson(subEvidence), expected_canonical_json: stableJson(canonical) } };
  }
  const evidence = { validation, matterSources: {} };
  const request = audit.passed === 2 && audit.refused === 0 ? {
    manifest: { version, packageSha256, parentPackageSha256: policeParent.packageSha256, evidenceSha256: publicationValueHash(evidence) },
    package_json: stableJson(payload), evidence_json: stableJson(evidence), expected_canonical_json: stableJson(canonical),
  } : null;
  return { payload, packageSha256, audit, request };
}
