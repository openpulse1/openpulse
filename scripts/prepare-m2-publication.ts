#!/usr/bin/env tsx
/** Build the offline reviewed-data package and record admission by the existing publisher. */
import { createHash, randomBytes } from 'node:crypto';
import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { buildReviewedM2, compareOfficialCounts, csv, spotCheckRows } from '../lib/entities/m2-reviewed-package';
import { evaluateReviewedM2Cases } from '../lib/entities/m2-golden-checks';
import { preparePublication, publicationValueHash, serializePublication, type PublicationInput } from '../lib/entities/publication-package';
import { buildPublicationRequest } from '../lib/entities/publication-publisher';
import { sha256 } from '../lib/entities/discovery';
import { publicationImplementationSha256 } from './prepare-entity-publication';

function readInputs(root: string) {
  const hashes: Record<string, string> = {};
  const read = (relative: string) => {
    const path = join(root, relative);
    const info = lstatSync(path);
    if (!info.isFile() || info.size > 2_000_000) throw new Error('INVALID_M2_REVIEW_ARTIFACT');
    const bytes = readFileSync(path);
    hashes[relative] = createHash('sha256').update(bytes).digest('hex');
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  };
  const json = (relative: string): unknown => JSON.parse(read(relative));
  const input = {
    roster: json('m2-parliament-20261125/roster.json'),
    directory: read('m2-parliament-20261125/samples/directory.html'),
    parliamentRetrievedAt: read('m2-parliament-20261125/samples/directory.retrieved-at').trim(),
    tiers: [
      json('m2-parliament-review-20261125/accepted-tier-A.json'),
      json('m2-parliament-review-20261125/accepted-tier-B.json'),
    ] as [unknown, unknown],
    gapProposals: json('m2-parliament-review-20261125/proposals.json'),
    cabinet: read('m2-cabinet-20261125/samples/directory.html'),
    cabinetRetrievedAt: read('m2-cabinet-20261125/samples/directory.retrieved-at').trim(),
    madlangaDraft: read('m2-madlanga-20261125/MADLANGA-DRAFT-1.md'),
  };
  const expectedParliament = json('m2-cabinet-20261125/part3/parliament-reconciliation.json');
  const expectedCabinet = z.object({ records: z.array(z.unknown()), sourceSha256: z.string(), retrievedAt: z.string() })
    .parse(json('m2-cabinet-20261125/part3/cabinet-reconciliation.json'));
  read('m2-madlanga-20261125/docs.tsv');
  read('m2-golden-set-20261125/cases-v1.json');
  return { input, hashes, expectedParliament, expectedCabinet };
}

function publisherPreflight(collection: ReturnType<typeof buildReviewedM2>['parliament'], now: number) {
  const { sourceUrl, retrievedAt, sourceSha256, snapshotSha256, revoked } = collection.receipt;
  const implementationSha256 = publicationImplementationSha256();
  const input: PublicationInput = {
    registerCaptures: [{ sourceUrl: z.literal('https://www.parliament.gov.za/group-details').parse(sourceUrl),
      retrievedAt, sourceSha256, snapshotSha256, revoked, raw: collection.raw }],
    canonicalEntities: [], observations: [], sourceRecords: [], inputFiles: [], implementationSha256,
    policy: { registerId: 'za-parliament-members', maxAgeDays: 7, enabled: true },
  };
  const proof = preparePublication(input, now);
  const findings = { expiry: proof.manifest.expiry, checkedAt: new Date(now).toISOString(), canonicalStateCompared: false,
    catalogCount: proof.manifest.outputs.catalogCount, verifiedCount: proof.manifest.outputs.verifiedCount };
  try {
    buildPublicationRequest({ input, files: serializePublication(proof) }, implementationSha256, now);
    return { status: 'shape_incompatible', code: 'M1_CANNOT_REPRESENT_M2', ...findings };
  } catch (error) {
    return { status: 'rejected', code: error instanceof Error && error.message === 'PUBLICATION_EXPIRED'
      ? error.message : 'M1_ADMISSION_UNEXPECTED', ...findings };
  }
}

function writeArtifact(path: string, value: string) {
  // Refuse personal ID numbers and contact fields in the exported review data.
  if (/(?<![\p{L}\p{N}])\d{13}(?![\p{L}\p{N}])/u.test(value)
    || value.includes('@')) throw new Error('PRIVATE_DATA_IN_M2_ARTIFACT');
  writeFileSync(path, value, { flag: 'wx', mode: 0o600 });
}

export function main(argv = process.argv.slice(2)) {
  const [root, out, asOf, ...rest] = argv;
  if (!root || !out || !asOf || rest.length || !isAbsolute(root) || !isAbsolute(out)
    || !z.iso.date().safeParse(asOf).success) throw new Error('USE_ABSOLUTE_EVIDENCE_AND_OUTPUT_PATHS_AND_AS_OF_DATE');
  const info = lstatSync(out);
  if (!info.isDirectory() || (info.mode & 0o777) !== 0o700) throw new Error('PRIVATE_OUTPUT_DIRECTORY_REQUIRED');

  const { input, hashes, expectedParliament, expectedCabinet } = readInputs(root);
  const { payload, packageSha256, parliament, replay } = buildReviewedM2(input);
  if (replay.parliament !== publicationValueHash(expectedParliament)
    || replay.cabinet !== publicationValueHash(expectedCabinet.records)
    || payload.cabinet.source.sha256 !== expectedCabinet.sourceSha256
    || payload.cabinet.source.retrievedAt !== expectedCabinet.retrievedAt) throw new Error('FROZEN_M2_CROSSWALK_MISMATCH');
  const gold = readFileSync(resolve(__dirname, '../docs/phase-3/entity-intelligence/golden-set/cases-v1.json'), 'utf8');
  const counts = compareOfficialCounts(payload);
  const golden = evaluateReviewedM2Cases(payload, JSON.parse(gold), asOf);
  const preflight = publisherPreflight(parliament, Date.now());
  const seed = randomBytes(32).toString('hex');
  const sample = spotCheckRows(payload, seed);
  if (sample.length !== 72 || counts.verdict !== 'pass' || golden.failed || golden.candidateChecks.some(check => !check.passed)) throw new Error('M2_CANDIDATE_VALIDATION_FAILED');

  const artifact = {
    status: 'offline_review_only', asOf, packageSha256, sourceHashes: hashes, frozenCrosswalkHashes: replay,
    goldenSetSha256: sha256(gold), spotCheckSeed: seed, publisher: preflight, payload,
  };
  const output = (file: string, data: unknown) => writeArtifact(join(out, file), JSON.stringify(data, null, 2) + '\n');
  output('publication-package.json', artifact);
  output('counts-vs-official-lists.json', { packageSha256, ...counts });
  output('golden-set-results.json', { packageSha256, ...golden });
  output('publisher-preflight.json', { packageSha256, ...preflight });
  writeArtifact(join(out, 'founder-spot-check.csv'), csv([
    ['Record type', 'Name', 'Matched name', 'House', 'Party', 'Reviewed status', 'Official source URL', 'Official profile or source reference'],
    ...sample,
  ]));
  console.log(JSON.stringify({ status: artifact.status, packageSha256, roster: counts.roster, cabinet: counts.cabinet,
    madlanga: counts.madlanga, golden: { passed: golden.passed, failed: golden.failed, uncovered: golden.uncovered },
    publisher: preflight.code, spotCheckRows: sample.length }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    main();
  } catch (error) {
    const code = error instanceof Error && /^[A-Z][A-Z0-9_]+$/u.test(error.message)
      ? error.message : 'M2_PREPARATION_FAILED';
    console.error(code);
    process.exitCode = 1;
  }
}
