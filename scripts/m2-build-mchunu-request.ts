#!/usr/bin/env tsx
/**
 * Builds the one-row request for Senzo Mchunu's suspended Police office fact, sourced from the
 * Parliament statement of 9 December 2026. Offline: never connects to a database or the network.
 *
 *   tsx scripts/m2-build-mchunu-request.ts --draft <police draft admission-package.json>
 *     --parent-request <live parent request.json> --receipt <statement receipt.json>
 *     --statement <statement.html> --census <target census json> --reviewed-on <YYYY-MM-DD>
 *     --out <new directory>
 *
 * Writes request.json, approval.json and summary.json for scripts/entities/m2-publish.sh.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { stableJson } from '../lib/entities/discovery';
import {
  M2_PUBLICATION_VERSION, m2CanonicalSnapshot, m2PayloadSchema, m2ValidationEvidence, type M2Row,
} from '../lib/entities/m2-publication-contract';
import { m2ClaimHash, validateM2Publication } from '../lib/entities/m2-publication-validator';
import { publicationValueHash } from '../lib/entities/publication-package';
import { sha256 } from '../lib/official-documents/catalogues';
import { parliamentStatement, visibleText } from './capture-m2-parliament-statement';

/** The two-row police draft of 11 December and the live Cachalia package it now follows. */
export const mchunuInputs = {
  draftSha256: '50a23b77ab5e722e7a16bc0ca3f16ecbcfd83c8bed05f4cbb8c9658ba6c77881',
  parentSha256: 'b040724803ad2f9b36b401fca9cd846962274565e54484e37ec7d05fc9e80d61',
  parentRows: 547,
} as const;
const KEYS = ['draft', 'parent-request', 'receipt', 'statement', 'census', 'reviewed-on', 'out'] as const;
type OfficeRow = Extract<M2Row, { kind: 'office_fact' }>;

export function buildMchunuRequest(input: {
  draft: unknown; parentPackageSha256: string; receipt: unknown; statement: Buffer; canonical: unknown;
  reviewedOn: string; checkedAt: string;
}) {
  const draft = m2PayloadSchema.parse(input.draft);
  if (publicationValueHash(draft) !== mchunuInputs.draftSha256) throw new Error('M2_MCHUNU_DRAFT_MISMATCH');
  if (input.parentPackageSha256 !== mchunuInputs.parentSha256) throw new Error('M2_MCHUNU_PARENT_MISMATCH');
  const receipt = z.object({ url: z.literal(parliamentStatement.url), passage: z.literal(parliamentStatement.passage),
    locator: z.literal(parliamentStatement.locator), sha256: z.string(), capturedAt: z.iso.datetime() }).parse(input.receipt);
  if (sha256(input.statement) !== receipt.sha256 || !visibleText(input.statement.toString('utf8')).includes(receipt.passage)) {
    throw new Error('M2_MCHUNU_STATEMENT_INTEGRITY');
  }
  const reviewedOn = z.iso.date().parse(input.reviewedOn);
  const capturedDay = new Date(Date.parse(receipt.capturedAt) + 7_200_000).toISOString().slice(0, 10);
  if (reviewedOn < capturedDay) throw new Error('M2_MCHUNU_REVIEW_BEFORE_CAPTURE');
  const canonical = m2CanonicalSnapshot.parse(input.canonical);
  if (canonical.revisions.length !== mchunuInputs.parentRows) throw new Error('M2_MCHUNU_CENSUS_MISMATCH');
  const original = draft.rows.find((row): row is OfficeRow => row.kind === 'office_fact' && row.data.status === 'suspended');
  if (!original || original.data.personName !== 'Senzo Mchunu' || original.data.office !== 'Minister of Police') {
    throw new Error('M2_MCHUNU_ROW_MISSING');
  }
  const unreviewed: OfficeRow = { ...original,
    source: { url: receipt.url, captureSha256: receipt.sha256, capturedAt: receipt.capturedAt, locator: receipt.locator, revoked: false },
    data: { ...original.data, reverifiedOn: reviewedOn } };
  const claimSha256 = m2ClaimHash(unreviewed);
  const body = { claimSha256, reviewedOn };
  const decision = { ...body, decisionSha256: publicationValueHash(body) };
  const row = { ...unreviewed, founderReview: { decisionSha256: decision.decisionSha256, reviewedOn } };
  const canonicalSnapshotSha256 = publicationValueHash(canonical);
  const payload = m2PayloadSchema.parse({ version: M2_PUBLICATION_VERSION, canonicalSnapshotSha256, rows: [row] });
  const packageSha256 = publicationValueHash(payload);
  const validation = m2ValidationEvidence.parse({ canonical, founderDecisions: [decision], captures: [{ url: receipt.url,
    captureSha256: receipt.sha256, capturedAt: receipt.capturedAt, revoked: false, kind: 'official_record', claims: [claimSha256] }] });
  const audit = validateM2Publication({ payload, packageSha256 },
    { expectedPackageSha256: packageSha256, checkedAt: input.checkedAt, evidence: validation });
  if (audit.code || audit.passed !== 1 || audit.refused !== 0) {
    throw new Error('M2_MCHUNU_NOT_CLEAN:' + (audit.code ?? JSON.stringify(audit.byCode)));
  }
  const evidence = { validation, matterSources: {} };
  const request = {
    manifest: { version: M2_PUBLICATION_VERSION, packageSha256, parentPackageSha256: mchunuInputs.parentSha256,
      evidenceSha256: publicationValueHash(evidence) },
    package_json: stableJson(payload), evidence_json: stableJson(evidence), expected_canonical_json: stableJson(canonical),
  };
  return { request, row, audit };
}

export function main(argv = process.argv.slice(2)) {
  const args = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i]?.slice(2), value = argv[i + 1];
    if (!argv[i]?.startsWith('--') || !KEYS.includes(key as typeof KEYS[number]) || args.has(key!) || !value) throw new Error('INVALID_CLI_OPTION');
    args.set(key!, value);
  }
  for (const key of KEYS) if (!args.has(key)) throw new Error('REQUIRED_OPTION:' + key);
  const out = args.get('out')!;
  if (!isAbsolute(out)) throw new Error('ABSOLUTE_OUT_REQUIRED');
  const read = (key: string) => JSON.parse(readFileSync(resolve(args.get(key)!), 'utf8'));
  const parent = read('parent-request');
  const checkedAt = new Date().toISOString();
  const { request, row, audit } = buildMchunuRequest({ draft: read('draft').payload, parentPackageSha256: parent.manifest.packageSha256,
    receipt: read('receipt'), statement: readFileSync(resolve(args.get('statement')!)), canonical: read('census'),
    reviewedOn: args.get('reviewed-on')!, checkedAt });
  mkdirSync(out, { recursive: false, mode: 0o700 });
  const write = (name: string, value: unknown) => writeFileSync(join(out, name), JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600 });
  write('request.json', request);
  write('approval.json', request.manifest);
  const summary = { checkedAt, ...request.manifest, passed: audit.passed, refused: audit.refused,
    rows: [{ kind: row.kind, person: row.data.personName, office: row.data.office, status: row.data.status,
      source: row.source.url, locator: row.source.locator, reviewedOn: row.founderReview.reviewedOn }] };
  write('summary.json', summary);
  console.log(JSON.stringify(summary, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { main(); } catch (error) { console.error(error instanceof Error ? error.message : 'M2_MCHUNU_BUILD_FAILED'); process.exitCode = 1; }
}
