#!/usr/bin/env tsx
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { buildM2AdmissionEvidence, m2DirectoryArchives, type AdmissionInput } from '../lib/entities/m2-admission-evidence';
import { m2Digest } from '../lib/entities/m2-publication-contract';
import { csv } from '../lib/entities/m2-reviewed-package';
import { m2ClaimHash } from '../lib/entities/m2-publication-validator';
import { readCommissionArchive } from './lib/m2-commission-archive';
import { publicationValueHash } from '../lib/entities/publication-package';

const fileRef = z.strictObject({ path: z.string().refine(isAbsolute), sha256: m2Digest });
const inputSchema = z.strictObject({
  archiveRoot: z.string().refine(isAbsolute),
  rehearsal: fileRef, snapshot: fileRef, founderDecisions: fileRef,
  fresh: fileRef.optional(),
  prior: z.strictObject({ package: fileRef, evidence: fileRef }).optional(),
  remaining: z.strictObject({ receipts: fileRef, sums: fileRef, proposals: fileRef }).optional(),
});
const rehearsalSchema = z.object({
  payload: z.object({ version: z.literal('m2-reviewed-package-v1') }).passthrough(),
  packageSha256: m2Digest, sourceHashes: z.record(z.string(), m2Digest),
});

function readJson(text: string): unknown { return JSON.parse(text); }

function readPinnedM2Bytes(ref: z.infer<typeof fileRef>) {
  const file = lstatSync(ref.path);
  if (!isAbsolute(ref.path) || !file.isFile() || file.size > 8_000_000) throw new Error('M2_INPUT_FILE_INVALID');
  const bytes = readFileSync(ref.path);
  if (createHash('sha256').update(bytes).digest('hex') !== ref.sha256) throw new Error('M2_FILE_HASH_MISMATCH');
  return bytes;
}

export function readPinnedM2File(ref: z.infer<typeof fileRef>) {
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readPinnedM2Bytes(ref));
}

function frozenInputs(path: string, sha256: string) {
  const input = inputSchema.parse(readJson(readPinnedM2File({ path, sha256 })));
  const rehearsal = rehearsalSchema.parse(readJson(readPinnedM2File(input.rehearsal)));
  const raw = (relative: string) => readPinnedM2File({
    path: join(input.archiveRoot, relative), sha256: m2Digest.parse(rehearsal.sourceHashes[relative]),
  });
  const json = (relative: string) => readJson(raw(relative));
  const parliament = 'm2-parliament-20261125/samples';
  const cabinet = 'm2-cabinet-20261125/samples';
  const parliamentCrosswalk = 'm2-cabinet-20261125/part3/parliament-reconciliation.json';
  const cabinetCrosswalk = 'm2-cabinet-20261125/part3/cabinet-reconciliation.json';
  const savedCabinet = z.object({ records: z.array(z.unknown()), sourceSha256: m2Digest, retrievedAt: z.string() }).parse(json(cabinetCrosswalk));
  const historical: AdmissionInput['historical'] = {
    roster: json('m2-parliament-20261125/roster.json'),
    directory: raw(parliament + '/directory.html'),
    parliamentRetrievedAt: raw(parliament + '/directory.retrieved-at').trim(),
    tiers: [json('m2-parliament-review-20261125/accepted-tier-A.json'), json('m2-parliament-review-20261125/accepted-tier-B.json')],
    gapProposals: json('m2-parliament-review-20261125/proposals.json'),
    cabinet: raw(cabinet + '/directory.html'),
    cabinetRetrievedAt: raw(cabinet + '/directory.retrieved-at').trim(),
    madlangaDraft: raw('m2-madlanga-20261125/MADLANGA-DRAFT-1.md'),
  };
  if (savedCabinet.retrievedAt !== historical.cabinetRetrievedAt
    || savedCabinet.sourceSha256 !== rehearsal.sourceHashes[cabinet + '/directory.html']) throw new Error('M2_FROZEN_CAPTURE_MISMATCH');
  return {
    historical, rehearsal: rehearsal as unknown as AdmissionInput['rehearsal'],
    frozenCrosswalks: {
      parliament: { rowHash: publicationValueHash(json(parliamentCrosswalk)), fileSha256: rehearsal.sourceHashes[parliamentCrosswalk] },
      cabinet: { rowHash: publicationValueHash(savedCabinet.records), fileSha256: rehearsal.sourceHashes[cabinetCrosswalk] },
    },
    snapshot: readJson(readPinnedM2File(input.snapshot)),
    decisionFile: readJson(readPinnedM2File(input.founderDecisions)),
    fresh: input.fresh ? readFresh(input.fresh) : undefined,
    remaining: input.remaining ? { commission: readCommissionArchive(input.remaining, readPinnedM2File, readPinnedM2Bytes) } : undefined,
    prior: input.prior ? {
      package: readJson(readPinnedM2File(input.prior.package)),
      evidence: readJson(readPinnedM2File(input.prior.evidence)),
    } : undefined,
  };
}

function readFresh(ref: z.infer<typeof fileRef>) {
  const archive = m2DirectoryArchives.parse(readJson(readPinnedM2File(ref)));
  const directory = resolve(ref.path, '..');
  return {
    directory: readPinnedM2File({ path: join(directory, 'parliament.html'), sha256: archive.parliament.sha256 }),
    parliamentRetrievedAt: archive.parliament.retrievedAt,
    cabinet: readPinnedM2File({ path: join(directory, 'cabinet.html'), sha256: archive.cabinet.sha256 }),
    cabinetRetrievedAt: archive.cabinet.retrievedAt,
  };
}

function reviewLabel(data: (ReturnType<typeof buildM2AdmissionEvidence>)['reviewQueue'][number]['row']['data']) {
  if ('officialName' in data) return data.officialName;
  if ('name' in data) return data.name;
  if ('personName' in data) return data.personName;
  if ('title' in data) return data.title;
  if ('reference' in data) return data.reference;
  return '';
}

type Built = ReturnType<typeof buildM2AdmissionEvidence>;

function carrySheet(report: NonNullable<Built['carryForward']>, plan: Built['identityPlan'], snapshotSha256: string) {
  const header = ['Section', 'Kind', 'Record', 'Old values', 'New values', 'Claim SHA-256', 'Approval list SHA-256'];
  const summary = Object.entries(report.batches).map(([section, batch]) =>
    ['BATCH', section, String(batch.count), '', '', '', batch.listSha256]);
  summary.push(['BATCH', 'HISTORICAL_EXACT_ROSTER', String(report.exactPreviously), '', '', '', '']);
  const display = (side: (typeof report.changes)[number]['before']) =>
    side ? JSON.stringify({ kind: side.row.kind, ...side.row.data, source: side.row.source, directory: side.directoryRecord }) : '';
  const rows = (status: (typeof report.changes)[number]['status']) => report.changes
    .filter(change => change.status === status)
    .map(({ before, after }) => {
      const side = after ?? before!;
      return [status, side.row.kind, reviewLabel(side.row.data), display(before), display(after),
        after?.claimSha256 ?? '', ''];
    });
  const sourceChanges = report.membershipDrift.map(row =>
    ['CHANGED', 'parliament_directory', row.after?.full_name ?? row.before?.full_name ?? '', JSON.stringify(row.before),
      JSON.stringify(row.after), '', '']);
  const reuse = plan.reuse.map(row => [row.basis === 'official_name' ? 'IDENTITY_REUSE' : 'IDENTITY_VARIANT_REVIEW',
    'roster_link', row.name,
    JSON.stringify({ name: row.entityName, entityId: row.entityId }),
    JSON.stringify({ authorityKey: row.authorityKey, entityId: row.entityId, canonicalSnapshotSha256: snapshotSha256 }),
    row.claimSha256, '']);
  const people = plan.people.map(row => ['NEW_IDENTITY_PLAN', row.kind, row.name,
    JSON.stringify({ canonicalCandidates: row.canonicalCandidates }),
    JSON.stringify({ proposedId: row.proposedId, sharedRosterAuthority: row.sharedRosterAuthority, codes: row.codes }),
    row.claimSha256, '']);
  return csv([header, ...summary, ...rows('CARRY_FORWARD'), ...rows('EXACT_ROSTER'), ...rows('CHANGED'),
    ...sourceChanges, ...rows('NEEDS_REVIEW'), ...rows('HELD'), ...rows('UNCHANGED_APPROVED'), ...reuse, ...people]);
}

function remainingSheet(built: Built, remaining: NonNullable<Built['remaining']>) {
  const header = ['Section', 'Record', 'Claim SHA-256', 'Approval list SHA-256', 'Details'];
  const batches = Object.entries(remaining.batches).map(([kind, batch]) =>
    ['BATCH', kind, '', batch.listSha256, String(batch.count)]);
  const cabinetClaims = new Set(remaining.batches.CABINET.claims);
  const cabinet = built.envelope.payload.rows.flatMap(row => {
    if (row.kind !== 'cabinet_entry' || !cabinetClaims.has(m2ClaimHash(row))) return [];
    return [['CABINET', row.data.name, m2ClaimHash(row), '', JSON.stringify({ ...row.data, profile: row.source.locator })]];
  });
  const departures = remaining.departures.map(row => ['DIRECTORY_DEPARTURES', row.data.officialName, m2ClaimHash(row), '',
    JSON.stringify({ ...row.data, firstAbsent: row.source })]);
  const gaps = remaining.cabinetGaps.map(row => ['CABINET_IDENTITY_GAP', row.name, '', '', JSON.stringify(row)]);
  const holds = remaining.cabinetLabelHolds.map(row => ['CABINET_LABEL_HOLD', reviewLabel(row.row.data), m2ClaimHash(row.row), '',
    JSON.stringify({ exactNameLabel: row.exactNameLabel, exactOfficeLabel: row.exactOfficeLabel, listedOffice: row.row.data.listedOffice,
      code: row.row.data.hold, profile: row.row.source.locator })]);
  const body = built.envelope.payload.rows.flatMap(row => row.kind === 'commission_body'
    ? [['COMMISSION_BODY', row.data.name, m2ClaimHash(row), '', JSON.stringify(row.data.proclamationChain)]] : []);
  const matter = built.envelope.payload.rows.flatMap(row => {
    if (row.kind !== 'matter_candidate') return [];
    const plan = remaining.commission?.matters.find(item => item.matter === row.data.reviewReference);
    return [['MATTER', row.data.reviewReference, m2ClaimHash(row), '', JSON.stringify({ ...plan, anchor: row.data.anchor, hold: row.data.hold })]];
  });
  const people = built.identityPlan.people.map(person => {
    const outcome = built.audit.rows[person.rowNumber - 1];
    return [person.kind === 'office_fact' ? 'POLICE_IDENTITY' : 'COMMISSION_IDENTITY', person.name, person.claimSha256, '',
      JSON.stringify({ ...person, admittedRosterIdentity: outcome.rosterIdentity, refusalCodes: outcome.codes })];
  });
  return csv([header, ...batches, ...cabinet, ...gaps, ...holds, ...departures, ...body, ...matter, ...people]);
}

export function main(args: string[]) {
  const [path, sha256, out, checkedAt, ...extra] = args;
  if (!path || !m2Digest.safeParse(sha256).success || !out || !isAbsolute(out) || !checkedAt || extra.length) throw new Error('M2_EVIDENCE_USAGE');
  const directory = lstatSync(out);
  if (!directory.isDirectory() || (directory.mode & 0o777) !== 0o700) throw new Error('M2_PRIVATE_OUTPUT_DIRECTORY_REQUIRED');
  const built = buildM2AdmissionEvidence({ ...frozenInputs(path, sha256), checkedAt });
  const write = (name: string, value: string) => writeFileSync(join(out, name), value, { mode: 0o600, flag: 'wx' });
  const json = (name: string, value: unknown) => write(name, JSON.stringify(value, null, 2) + '\n');
  json('admission-package.json', built.envelope);
  json('trusted-evidence.json', built.evidence);
  json('admission-validation.json', built.audit);
  if (built.remaining) {
    json('remaining-blocks.json', built.remaining);
    json('identity-plan.json', built.identityPlan);
    write('founder-review.csv', remainingSheet(built, built.remaining));
  } else if (built.carryForward) {
    json('carry-forward.json', built.carryForward);
    json('identity-plan.json', built.identityPlan);
    write('founder-review.csv', carrySheet(built.carryForward, built.identityPlan, built.envelope.payload.canonicalSnapshotSha256!));
  } else write('founder-review.csv', csv([
    ['Row', 'Kind', 'Record', 'Claim SHA-256', 'Source URL', 'Source locator', 'Claim details', 'Refusal codes'],
    ...built.reviewQueue.map(({ index, row, claimSha256, codes }) => [
      String(index), row.kind, reviewLabel(row.data), claimSha256, row.source.url ?? '', row.source.locator ?? '',
      JSON.stringify(row.data, (field, value) =>
        ['identity', 'parliamentKey', 'canonicalId', 'body'].includes(field) ? undefined : value), codes.join(' '),
    ]),
  ]));
  console.log(JSON.stringify({ passed: built.audit.passed, refused: built.audit.refused, reviewQueue: built.reviewQueue.length,
    decisions: built.evidence.founderDecisions.length, captures: built.evidence.captures.length,
    packageSha256: built.envelope.packageSha256, byKind: built.audit.byKind, byCode: built.audit.byCode }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { main(process.argv.slice(2)); }
  catch (error) {
    console.error(error instanceof Error && /^[A-Z][A-Z0-9_]+$/u.test(error.message) ? error.message : 'M2_EVIDENCE_BUILD_REFUSED');
    process.exitCode = 1;
  }
}
