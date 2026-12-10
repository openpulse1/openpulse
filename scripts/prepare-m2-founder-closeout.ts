#!/usr/bin/env tsx
import { mkdirSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { normalizeEntityName } from '../lib/ai/entity-name-matcher';
import { sha256 } from '../lib/entities/discovery';
import { founderDecisionFile } from '../lib/entities/m2-admission-evidence';
import {
  m2Digest, m2PayloadSchema, m2RowSchema, m2StrictEnvelopeSchema, m2Timestamp, m2ValidationEvidence, type M2PersonIdentityDecision,
  type M2Row, type M2ValidationEvidence,
} from '../lib/entities/m2-publication-contract';
import { commissionPersonAuthorityKey, m2ClaimHash, validateM2Publication } from '../lib/entities/m2-publication-validator';
import { proposeCanonicalId, publicationValueHash } from '../lib/entities/publication-package';
import { readPinnedM2File } from './build-m2-admission-evidence';

const approvalHash = '0a4a4945b3d485ff4c280c08eb443ac0f28b849cd14747053d380c527fa253e8';
const sheetHash = 'c35d953387c97bc69bb0d23fba5ffb2502b1d483daa4e556c3a6077cb3f556e7';
const reviewedOn = '2026-12-10';
const newCommissionPeople = new Set(['Mbuyiseli Madlanga', 'Sesi Baloyi SC', 'Sandile Khumalo SC', 'Terry Motau SC',
  'Matthew Chaskalson SC', 'Jeremy Michaels', 'Julius Mkhwanazi', 'Ulrich Roux', 'Serge Cabonge',
  'Ntandazo Sifolo', 'Feroz Khan', 'Fannie Nkosi']);
const existingCommissionPeople = new Set(['Nhlanhla Mkhwanazi', 'Dumisani Khumalo', 'Brown Mogotsi', 'Marius van der Merwe',
  'Lesetja Senona', 'Suliman Carrim', 'Vusimuzi Matlala', 'Shadrack Sibiya', 'Katiso Molefe']);
const fileRef = z.strictObject({ path: z.string().refine(isAbsolute), sha256: m2Digest });
const inputsSchema = z.strictObject({
  approvals: fileRef, sheet: fileRef, founderDecisions: fileRef, package: fileRef, evidence: fileRef, validation: fileRef,
});
const reviewed = { sourceClaimSha256: m2Digest, reviewedBy: z.literal('founder'), reviewedOn: z.literal(reviewedOn) };
const identityDecision = z.strictObject({
  ...reviewed, disposition: z.literal('person_identity'), kind: z.enum(['new_person', 'existing_person', 'roster_member']),
  authorityKey: m2Digest.nullable(), canonicalId: z.uuid().nullable(),
});
const disposition = z.discriminatedUnion('disposition', [
  z.strictObject({ ...reviewed, disposition: z.literal('approve') }),
  z.strictObject({ ...reviewed, disposition: z.literal('hold') }),
  z.strictObject({ ...reviewed, disposition: z.literal('drop') }),
  identityDecision,
]);
const sealedFounderFile = founderDecisionFile.extend({ commissionCloseout: z.strictObject({
  parentPackageSha256: m2Digest, approvalsSha256: m2Digest, sheetSha256: m2Digest,
  canonicalSnapshotSha256: m2Digest, decisions: z.array(disposition).length(37),
}) });
const counts = z.record(z.string(), z.number().int().nonnegative());
const validationSummary = z.object({
  packageSha256: m2Digest, byKind: z.record(z.string(), z.object({ passed: z.number().int(), refused: z.number().int() })),
  byCode: counts, passed: z.number().int(), refused: z.number().int(),
});

type SealedFounderFile = z.infer<typeof sealedFounderFile>;
type Disposition = z.infer<typeof disposition>;
type Role = Extract<M2Row, { kind: 'commission_office_holder' | 'commission_participant' }>;

function exactOwner(name: string, evidence: M2ValidationEvidence) {
  const normalized = normalizeEntityName(name);
  const matches = evidence.canonical?.entities.filter(entity => entity.type === 'person'
    && [entity.name, ...entity.aliases].some(value => normalizeEntityName(value) === normalized));
  if (matches?.length !== 1) throw new Error('M2_CLOSEOUT_CANONICAL_TARGET_AMBIGUOUS');
  return matches[0].id;
}

function personDecisions(rows: M2Row[], evidence: M2ValidationEvidence, bodyKey: string) {
  const roster = rows.filter(row => row.kind === 'roster_link' && [row.data.officialName, row.data.rosterName]
    .some(name => normalizeEntityName(name) === 'senzo mchunu'));
  if (roster.length !== 1 || roster[0].kind !== 'roster_link' || !roster[0].data.identity.authorityKey) {
    throw new Error('M2_CLOSEOUT_ROSTER_TARGET_AMBIGUOUS');
  }
  const rosterAuthority = roster[0].data.identity.authorityKey;
  const roles = rows.filter((row): row is Role => row.kind === 'commission_office_holder' || row.kind === 'commission_participant');
  if (roles.length !== 22 || new Set(roles.map(row => row.data.name)).size !== roles.length) {
    throw new Error('M2_CLOSEOUT_ROLES_MISMATCH');
  }
  const person = (row: M2Row, kind: z.infer<typeof identityDecision>['kind'], authorityKey: string | null, canonicalId: string | null) =>
    identityDecision.parse({ sourceClaimSha256: m2ClaimHash(row), disposition: 'person_identity', kind,
      reviewedOn, reviewedBy: 'founder', authorityKey, canonicalId });
  const result = roles.map(row => {
    const name = row.data.name;
    if (row.source.captureSha256) throw new Error('M2_CLOSEOUT_UNEXPECTED_ROLE_CAPTURE');
    if (newCommissionPeople.has(name)) return person(row, 'new_person', commissionPersonAuthorityKey(bodyKey, name), null);
    if (existingCommissionPeople.has(name)) return person(row, 'existing_person', null, exactOwner(name, evidence));
    if (name === 'Senzo Mchunu') return person(row, 'roster_member', rosterAuthority, null);
    throw new Error('M2_CLOSEOUT_ROLE_UNREVIEWED');
  });
  const cachalia = rows.filter(row => row.kind === 'office_fact' && row.data.personName === 'Firoz Cachalia');
  if (cachalia.length !== 1 || cachalia[0].source.captureSha256) throw new Error('M2_CLOSEOUT_OFFICE_MISMATCH');
  return [...result, person(cachalia[0], 'existing_person', null, exactOwner('Firoz Cachalia', evidence))];
}

export function prepareM2FounderCloseout(input: z.infer<typeof inputsSchema>) {
  if (input.approvals.sha256 !== approvalHash || input.sheet.sha256 !== sheetHash) throw new Error('M2_CLOSEOUT_APPROVALS_MISMATCH');
  readPinnedM2File(input.approvals);
  readPinnedM2File(input.sheet);
  const readJson = (ref: z.infer<typeof fileRef>): unknown => JSON.parse(readPinnedM2File(ref));
  const parent = m2StrictEnvelopeSchema.parse(readJson(input.package));
  const payload = m2PayloadSchema.parse(parent.payload);
  const evidence = m2ValidationEvidence.parse(readJson(input.evidence));
  const previous = validationSummary.parse(readJson(input.validation));
  const priorFounder = founderDecisionFile.parse(readJson(input.founderDecisions));
  const canonicalSnapshotSha256 = publicationValueHash(evidence.canonical);
  if (!evidence.canonical || parent.packageSha256 !== previous.packageSha256
    || publicationValueHash(payload) !== parent.packageSha256 || payload.canonicalSnapshotSha256 !== canonicalSnapshotSha256
    || publicationValueHash(priorFounder.identityReuse ?? []) !== publicationValueHash(evidence.identityReuse ?? [])) {
    throw new Error('M2_CLOSEOUT_PARENT_MISMATCH');
  }
  const bodies = payload.rows.filter(row => row.kind === 'commission_body');
  const body = bodies[0];
  if (bodies.length !== 1 || body.kind !== 'commission_body' || !body.data.identity.authorityKey
    || body.data.proclamationChain?.captured[0].reference !== 'R269/2025') throw new Error('M2_CLOSEOUT_BODY_MISMATCH');
  const bodyKey = body.data.identity.authorityKey;
  const matters = payload.rows.filter(row => row.kind === 'matter_candidate');
  if (matters.length !== 13 || matters.some((row, index) => row.data.reviewReference !== 'MM' + (index + 1))
    || matters[0].data.body !== proposeCanonicalId(bodyKey) || !matters[0].data.anchor) throw new Error('M2_CLOSEOUT_MATTERS_MISMATCH');
  const matterDecisions = matters.map(row => {
    let outcome: 'approve' | 'drop' | 'hold' = 'hold';
    if (row.data.reviewReference === 'MM1') outcome = 'approve';
    if (row.data.reviewReference === 'MM8') outcome = 'drop';
    return disposition.parse({ sourceClaimSha256: m2ClaimHash(row), reviewedBy: 'founder', reviewedOn, disposition: outcome });
  });
  const decisions = [disposition.parse({ sourceClaimSha256: m2ClaimHash(body), reviewedBy: 'founder', reviewedOn, disposition: 'approve' }),
    ...personDecisions(payload.rows, evidence, bodyKey), ...matterDecisions];
  const founder = sealedFounderFile.parse({ ...priorFounder, commissionCloseout: {
    parentPackageSha256: parent.packageSha256, approvalsSha256: approvalHash, sheetSha256: sheetHash, canonicalSnapshotSha256, decisions,
  } });
  return { founder, payload, evidence, previous, bodyId: proposeCanonicalId(bodyKey) };
}

function bindApproval(row: M2Row, decision: Disposition, bodyId: string, snapshotHash: string) {
  let linked = row;
  let personIdentity: M2PersonIdentityDecision | undefined;
  if (decision.disposition === 'person_identity') {
    const identity = { canonicalId: decision.canonicalId, authorityKey: decision.authorityKey };
    if (row.kind === 'commission_office_holder' || row.kind === 'commission_participant') {
      linked = m2RowSchema.parse({ ...row, data: { ...row.data, identity, body: bodyId } });
    } else if (row.kind === 'office_fact') {
      linked = { ...row, data: { ...row.data, identity } };
    } else throw new Error('M2_CLOSEOUT_IDENTITY_KIND_MISMATCH');
    personIdentity = { identity, kind: decision.kind, sourceClaimSha256: decision.sourceClaimSha256,
      claimSha256: m2ClaimHash(linked), reviewedBy: decision.reviewedBy, reviewedOn: decision.reviewedOn,
      canonicalSnapshotSha256: snapshotHash };
  }
  const claimSha256 = m2ClaimHash(linked);
  // Carry forward the existing office review date. The identity confirmation is a separate decision.
  const reviewedOn = row.kind === 'office_fact' ? z.iso.date().parse(row.founderReview?.reviewedOn) : decision.reviewedOn;
  const receipt = { claimSha256, reviewedOn, ...(personIdentity ? { personIdentity } : {}) };
  const decisionSha256 = publicationValueHash(receipt);
  return { row: { ...linked, founderReview: { decisionSha256, reviewedOn } }, receipt: { ...receipt, decisionSha256 } };
}

export function replayM2FounderCloseout(source: ReturnType<typeof prepareM2FounderCloseout>, founder: SealedFounderFile, checkedAt: string) {
  if (publicationValueHash(source.founder) !== publicationValueHash(founder)) throw new Error('M2_CLOSEOUT_SEAL_MISMATCH');
  const decisions = new Map(founder.commissionCloseout.decisions.map(decision => [decision.sourceClaimSha256, decision]));
  const receipts = new Map(source.evidence.founderDecisions.map(receipt => [receipt.decisionSha256, receipt]));
  const rows = source.payload.rows.flatMap(row => {
    const decision = decisions.get(m2ClaimHash(row));
    if (!decision) return [row];
    if (decision.disposition === 'drop') return [];
    if (decision.disposition === 'hold') {
      if (row.kind !== 'matter_candidate' || row.founderReview) throw new Error('M2_CLOSEOUT_HOLD_MISMATCH');
      return [{ ...row, data: { ...row.data, body: source.bodyId } }];
    }
    if (row.founderReview) receipts.delete(row.founderReview.decisionSha256);
    const applied = bindApproval(row, decision, source.bodyId, founder.commissionCloseout.canonicalSnapshotSha256);
    receipts.set(applied.receipt.decisionSha256, applied.receipt);
    return [applied.row];
  });
  const payload = m2PayloadSchema.parse({ ...source.payload, rows });
  const envelope = { packageSha256: publicationValueHash(payload), payload };
  const evidence = m2ValidationEvidence.parse({ ...source.evidence, founderDecisions: [...receipts.values()] });
  const audit = validateM2Publication(envelope, { expectedPackageSha256: envelope.packageSha256, evidence, checkedAt });
  if (audit.code) throw new Error(audit.code);
  const byCode = Object.fromEntries([...new Set([...Object.keys(source.previous.byCode), ...Object.keys(audit.byCode)])].sort()
    .map(key => [key, { before: source.previous.byCode[key] ?? 0, after: audit.byCode[key] ?? 0 }]));
  const byKind = Object.fromEntries(Object.keys(source.previous.byKind)
    .map(key => [key, { before: source.previous.byKind[key], after: audit.byKind[key] }]));
  return { envelope, evidence, audit, changes: { before: { passed: source.previous.passed, refused: source.previous.refused },
    after: { passed: audit.passed, refused: audit.refused }, byKind, byCode } };
}

function main() {
  const [inputPath, inputHash, checkedAt, outputDir] = process.argv.slice(2);
  if (!inputPath || !inputHash || !checkedAt || !outputDir) throw new Error('M2_CLOSEOUT_ARGUMENTS_REQUIRED');
  m2Timestamp.parse(checkedAt);
  const input = inputsSchema.parse(JSON.parse(readPinnedM2File({ path: resolve(inputPath), sha256: inputHash })));
  const source = prepareM2FounderCloseout(input);
  const json = (value: unknown) => JSON.stringify(value, null, 2) + '\n';
  const write = (name: string, value: unknown) => writeFileSync(join(outputDir, name), json(value), { mode: 0o600, flag: 'wx' });
  mkdirSync(outputDir, { mode: 0o700 });
  const founderPath = resolve(outputDir, 'founder-decisions.json');
  write('founder-decisions.json', source.founder);
  const founderSha256 = sha256(json(source.founder));
  const founder = sealedFounderFile.parse(JSON.parse(readPinnedM2File({ path: founderPath, sha256: founderSha256 })));
  const replay = replayM2FounderCloseout(source, founder, checkedAt);
  write('admission-package.json', replay.envelope);
  write('trusted-evidence.json', replay.evidence);
  write('admission-validation.json', replay.audit);
  write('changes.json', replay.changes);
  console.log(JSON.stringify({ founderSha256, packageSha256: replay.envelope.packageSha256, ...replay.changes.after }));
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1] ?? '')).href) {
  try { main(); } catch (error) {
    const message = error instanceof Error && /^M2_[A-Z_]+$/u.test(error.message) ? error.message : 'M2_CLOSEOUT_FAILED';
    console.error(message);
    process.exitCode = 1;
  }
}
