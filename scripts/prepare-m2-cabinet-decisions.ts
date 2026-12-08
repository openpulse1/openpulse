#!/usr/bin/env tsx
import { writeFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { founderDecisionFile } from '../lib/entities/m2-admission-evidence';
import { cabinetLabelHeld } from '../lib/entities/m2-cabinet-identity';
import {
  m2CanonicalId, m2Digest, m2PayloadSchema, m2SourceUrl, m2StrictEnvelopeSchema, m2ValidationEvidence,
  type M2CabinetIdentityDecision, type M2CabinetRow, type M2Row,
} from '../lib/entities/m2-publication-contract';
import { m2ClaimHash, validateM2Publication } from '../lib/entities/m2-publication-validator';
import { publicationValueHash } from '../lib/entities/publication-package';
import { readPinnedM2File } from './build-m2-admission-evidence';

const fileRef = z.strictObject({ path: z.string().refine(isAbsolute), sha256: m2Digest });
const inputsSchema = z.strictObject({
  founderDecisions: fileRef, confirmations: fileRef, remainingBlocks: fileRef, package: fileRef, evidence: fileRef,
});
const confirmationFile = z.strictObject({
  version: z.literal('m2-cabinet-identity-confirmations-v1'),
  sourceRemainingBlocksSha256: m2Digest,
  note: z.string().max(2000).optional(),
  confirmations: z.array(z.strictObject({
    directoryName: z.string().min(1).max(256), profile: m2SourceUrl,
    entityId: m2CanonicalId.nullable(), authorityKey: m2Digest.nullable(), rosterName: z.string().min(1).max(256).nullable(),
    reviewedBy: z.literal('founder'), reviewedOn: z.iso.date(),
  })).min(1).max(200),
});

type Confirmation = z.infer<typeof confirmationFile>['confirmations'][number];
type RosterRow = Extract<M2Row, { kind: 'roster_link' }>;

function checkMember(confirmation: Confirmation, roster: RosterRow[]) {
  const matches = roster.filter(row => row.data.identity.authorityKey === confirmation.authorityKey);
  const row = matches[0];
  if (matches.length !== 1 || ![row.data.officialName, row.data.rosterName].includes(confirmation.rosterName ?? '')) {
    throw new Error('M2_CABINET_ROSTER_CONFIRMATION_MISMATCH');
  }
}

export function prepareCabinetDecisions(input: {
  founderDecisions: unknown; confirmations: unknown; remainingBlocksSha256: string; package: unknown; evidence: unknown; checkedAt: string;
}) {
  const founder = founderDecisionFile.parse(input.founderDecisions);
  const confirmations = confirmationFile.parse(input.confirmations);
  if (confirmations.sourceRemainingBlocksSha256 !== input.remainingBlocksSha256) throw new Error('M2_CABINET_CONFIRMATION_SOURCE_MISMATCH');
  if (founder.cabinetIdentity?.length) throw new Error('M2_CABINET_CONFIRMATIONS_ALREADY_PRESENT');

  const envelope = m2StrictEnvelopeSchema.parse(input.package);
  const payload = m2PayloadSchema.parse(envelope.payload);
  const evidence = m2ValidationEvidence.parse(input.evidence);
  const audit = validateM2Publication(envelope, {
    expectedPackageSha256: envelope.packageSha256, checkedAt: input.checkedAt, evidence,
  });
  const snapshot = evidence.canonical;
  if (audit.code || !snapshot || audit.legacy) throw new Error('M2_CABINET_CONFIRMATION_PACKAGE_INVALID');
  const snapshotSha256 = publicationValueHash(snapshot);
  const admittedRoster = payload.rows.filter((row, index): row is RosterRow =>
    row.kind === 'roster_link' && audit.rows[index]?.verdict === 'pass');
  const gaps = payload.rows.filter((row): row is M2CabinetRow => row.kind === 'cabinet_entry' && !row.data.parliamentKey && !row.data.canonicalId);
  const used = new Set<string>();
  const cabinetIdentity = confirmations.confirmations.map((confirmation): M2CabinetIdentityDecision => {
    const { profile, directoryName, reviewedBy, reviewedOn, authorityKey, entityId } = confirmation;
    const matches = gaps.filter(row => row.source.locator === profile);
    const row = matches[0];
    if (matches.length !== 1 || row.data.name !== directoryName || row.data.matchType || cabinetLabelHeld(row.data)) {
      throw new Error('M2_CABINET_CONFIRMATION_PROFILE_MISMATCH');
    }
    const target = authorityKey ?? entityId;
    if (!target || used.has(profile) || used.has(target)) throw new Error('M2_CABINET_CONFIRMATION_DUPLICATE_OR_MISSING_TARGET');
    used.add(profile);
    used.add(target);
    const binding = { profile, claimSha256: m2ClaimHash(row), reviewedBy, reviewedOn };
    if (authorityKey) {
      checkMember(confirmation, admittedRoster);
      return { kind: 'member', ...binding, authorityKey };
    }
    if (!entityId || !snapshot.entities.some(person => person.id === entityId && person.type === 'person')) {
      throw new Error('M2_CABINET_CONFIRMATION_ENTITY_MISMATCH');
    }
    return { kind: 'non_member', ...binding, entityId, canonicalSnapshotSha256: snapshotSha256 };
  });
  return { ...founder, cabinetIdentity };
}

export function main(args: string[]) {
  const [path, sha256, checkedAt, out, ...extra] = args;
  if (!path || !m2Digest.safeParse(sha256).success || !checkedAt || !out || !isAbsolute(out) || extra.length) {
    throw new Error('M2_CABINET_CONFIRMATION_USAGE');
  }
  const read = (ref: z.infer<typeof fileRef>): unknown => JSON.parse(readPinnedM2File(ref));
  const inputs = inputsSchema.parse(read({ path, sha256 }));
  readPinnedM2File(inputs.remainingBlocks);
  const decision = prepareCabinetDecisions({
    founderDecisions: read(inputs.founderDecisions), confirmations: read(inputs.confirmations),
    remainingBlocksSha256: inputs.remainingBlocks.sha256, package: read(inputs.package), evidence: read(inputs.evidence), checkedAt,
  });
  writeFileSync(out, JSON.stringify(decision, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { main(process.argv.slice(2)); }
  catch (error) {
    console.error(error instanceof Error && /^[A-Z][A-Z0-9_]+$/u.test(error.message) ? error.message : 'M2_CABINET_CONFIRMATION_REFUSED');
    process.exitCode = 1;
  }
}
