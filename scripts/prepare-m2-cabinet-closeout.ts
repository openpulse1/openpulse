#!/usr/bin/env tsx
import { writeFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { founderDecisionFile } from '../lib/entities/m2-admission-evidence';
import { cabinetLabelComplete, proposeCabinetPersonId } from '../lib/entities/m2-cabinet-identity';
import {
  cabinetLabelHold, cabinetOffice, m2CanonicalId, m2Digest, m2PayloadSchema, m2RowSchema,
  m2SourceUrl, m2StrictEnvelopeSchema, m2ValidationEvidence, type M2CabinetIdentityDecision, type M2CabinetLabelDecision,
} from '../lib/entities/m2-publication-contract';
import { m2ClaimHash, validateM2Publication } from '../lib/entities/m2-publication-validator';
import { readPinnedM2File } from './build-m2-admission-evidence';

const fileRef = z.strictObject({ path: z.string().refine(isAbsolute), sha256: m2Digest });
const inputsSchema = z.strictObject({
  founderDecisions: fileRef, closeout: fileRef, remainingBlocks: fileRef, package: fileRef, evidence: fileRef,
});
const reviewed = {
  directoryName: z.string().min(1).max(256), profile: m2SourceUrl,
  reviewedBy: z.literal('founder'), reviewedOn: z.iso.date(),
};
const closeoutSchema = z.strictObject({
  version: z.literal('m2-founder-closeout-v1'), sourceRemainingBlocksSha256: m2Digest, note: z.string().max(2_000).optional(),
  newPeople: z.array(z.strictObject({ ...reviewed, proposedId: m2CanonicalId })).max(200),
  labelCorrections: z.array(z.strictObject({
    ...reviewed, capturedHold: cabinetLabelHold, capturedListedOffice: cabinetOffice,
    office: cabinetOffice, portfolio: z.string().trim().min(1).max(256).nullable(),
  })).max(200),
});
const remainingSchema = z.object({
  cabinetGaps: z.array(z.object({
    name: z.string(), profile: m2SourceUrl, proposedId: m2CanonicalId.nullable(), codes: z.array(z.string()),
  })).max(200),
  cabinetLabelHolds: z.array(z.object({ row: m2RowSchema })).max(200),
});

export function prepareCabinetCloseout(input: {
  founderDecisions: unknown; closeout: unknown; remainingBlocks: unknown; remainingBlocksSha256: string;
  package: unknown; evidence: unknown; checkedAt: string;
}) {
  const founder = founderDecisionFile.parse(input.founderDecisions);
  const closeout = closeoutSchema.parse(input.closeout);
  if (closeout.sourceRemainingBlocksSha256 !== input.remainingBlocksSha256) throw new Error('M2_CABINET_CLOSEOUT_SOURCE_MISMATCH');
  const remaining = remainingSchema.parse(input.remainingBlocks);
  const envelope = m2StrictEnvelopeSchema.parse(input.package);
  const payload = m2PayloadSchema.parse(envelope.payload);
  const evidence = m2ValidationEvidence.parse(input.evidence);
  const audit = validateM2Publication(envelope, {
    expectedPackageSha256: envelope.packageSha256, checkedAt: input.checkedAt, evidence,
  });
  const { canonicalSnapshotSha256 } = payload;
  if (audit.code || audit.legacy || !canonicalSnapshotSha256 || !evidence.canonical) throw new Error('M2_CABINET_CLOSEOUT_PACKAGE_INVALID');
  const usedProfiles = new Set([...(founder.cabinetIdentity ?? []), ...(founder.cabinetLabel ?? [])].map(row => row.profile));
  const findRow = (answer: z.infer<typeof closeoutSchema>['newPeople'][number] | z.infer<typeof closeoutSchema>['labelCorrections'][number],
    code: 'CABINET_IDENTITY_GAP' | 'CABINET_LABEL_HOLD') => {
    if (usedProfiles.has(answer.profile)) throw new Error('M2_CABINET_CLOSEOUT_DUPLICATE_PROFILE');
    usedProfiles.add(answer.profile);
    const matches = payload.rows.flatMap((row, index) =>
      row.kind === 'cabinet_entry' && row.source.locator === answer.profile ? [{ row, outcome: audit.rows[index] }] : []);
    const match = matches[0];
    if (matches.length !== 1 || match.row.data.name !== answer.directoryName
      || !match.outcome.codes.includes(code) || match.outcome.codes.some(reason => reason !== code && reason !== 'FOUNDER_REVIEW_MISSING')) {
      throw new Error('M2_CABINET_CLOSEOUT_CLAIM_MISMATCH');
    }
    const { profile, reviewedBy, reviewedOn } = answer;
    return { row: match.row, binding: { profile, reviewedBy, reviewedOn, claimSha256: m2ClaimHash(match.row) } };
  };
  const cabinetIdentity = closeout.newPeople.map((answer): M2CabinetIdentityDecision => {
    const { row, binding } = findRow(answer, 'CABINET_IDENTITY_GAP');
    const proposals = remaining.cabinetGaps.filter(item => item.profile === answer.profile);
    const proposal = proposals[0];
    if (row.data.parliamentKey || row.data.matchType || row.data.canonicalId || proposals.length !== 1
      || proposal.name !== answer.directoryName || proposal.codes.length || proposal.proposedId !== answer.proposedId
      || answer.proposedId !== proposeCabinetPersonId(answer.profile)) throw new Error('M2_CABINET_CLOSEOUT_PROPOSAL_MISMATCH');
    return { kind: 'new_person', ...binding, proposedId: answer.proposedId, canonicalSnapshotSha256 };
  });
  const cabinetLabel = closeout.labelCorrections.map((answer): M2CabinetLabelDecision => {
    const { row, binding } = findRow(answer, 'CABINET_LABEL_HOLD');
    const holds = remaining.cabinetLabelHolds.filter(item => item.row.source.locator === answer.profile);
    if (!cabinetLabelComplete(answer) || row.data.hold !== answer.capturedHold || row.data.listedOffice !== answer.capturedListedOffice
      || holds.length !== 1 || m2ClaimHash(holds[0].row) !== binding.claimSha256) throw new Error('M2_CABINET_CLOSEOUT_LABEL_MISMATCH');
    return { ...binding, office: answer.office, portfolio: answer.portfolio };
  });
  return founderDecisionFile.parse({
    ...founder,
    cabinetIdentity: [...(founder.cabinetIdentity ?? []), ...cabinetIdentity],
    cabinetLabel: [...(founder.cabinetLabel ?? []), ...cabinetLabel],
  });
}

export function main(args: string[]) {
  const [path, sha256, checkedAt, out, ...extra] = args;
  if (!path || !m2Digest.safeParse(sha256).success || !checkedAt || !out || !isAbsolute(out) || extra.length) {
    throw new Error('M2_CABINET_CLOSEOUT_USAGE');
  }
  const read = (ref: z.infer<typeof fileRef>): unknown => JSON.parse(readPinnedM2File(ref));
  const inputs = inputsSchema.parse(read({ path, sha256 }));
  const output = prepareCabinetCloseout({
    founderDecisions: read(inputs.founderDecisions), closeout: read(inputs.closeout), remainingBlocks: read(inputs.remainingBlocks),
    remainingBlocksSha256: inputs.remainingBlocks.sha256, package: read(inputs.package), evidence: read(inputs.evidence), checkedAt,
  });
  writeFileSync(out, JSON.stringify(output, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { main(process.argv.slice(2)); }
  catch (error) {
    console.error(error instanceof Error && /^[A-Z][A-Z0-9_]+$/u.test(error.message) ? error.message : 'M2_CABINET_CLOSEOUT_REFUSED');
    process.exitCode = 1;
  }
}
