#!/usr/bin/env tsx
import { mkdirSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { normalizeEntityName } from '../lib/ai/entity-name-matcher';
import {
  m2Digest, m2IdentityReuseDecision, m2PayloadSchema, m2SourceUrl, m2StrictEnvelopeSchema, m2Timestamp,
  m2ValidationEvidence, type M2Row, type M2ValidationEvidence,
} from '../lib/entities/m2-publication-contract';
import { m2ClaimHash, validateM2Publication } from '../lib/entities/m2-publication-validator';
import { publicationValueHash } from '../lib/entities/publication-package';
import { readPinnedM2File } from './build-m2-admission-evidence';

const reviewedOn = '2026-12-10';
const approvalsSha256 = '843e6b858e68fb226e76f4943b64e715088630f01144063429a4d27917115293';
const sourceReadmeSha256 = '33ab9a9897592e9854b6092703652d8475b001928fb395f09a6e6847eb48f2b8';
const personSourcesSha256 = 'b463c19458f7ac4c5b91e9d9f4642476217093e81d080bd2ccca27f2b1bd1a34';
const archiveVersionsSha256 = 'd75356074cf9f89e1ea30be2d5497e3c10872182aee956178303cd64df1afd38';
const commissionMedia = 'https://criminaljusticecommission.org.za/media';
const parentSha256 = '5956be6a41b9666df6bd3469f6e829685f0b37433789fa272b5368055e990a3e';
const ipid = {
  url: 'https://www.gov.za/sites/default/files/gcis_document/202511/independent-police-investigative-directorate-annual-report-2024-2025.pdf',
  captureSha256: 'f1b0e9f70c3c22a9d9aebf503abd005ada569502f804f7c7e34080315d77d994',
  locator: 'Foreword by the Minister, PDF page 8',
  documentDate: '2025-09-23',
} as const;
const fileRef = z.strictObject({ path: z.string().refine(isAbsolute), sha256: m2Digest });
const inputSchema = z.strictObject({
  approvals: fileRef, sourceReadme: fileRef, people: fileRef, versions: fileRef, package: fileRef, evidence: fileRef,
  parentAudit: fileRef, ipidLibraryRecord: fileRef.optional(),
});
const personSource = z.object({
  person: z.string().min(1), sourceKey: z.enum(['madlanga-media', 'govza-notices']), nativeId: z.string(),
  rawSha256: m2Digest, collectedAt: m2Timestamp, title: z.string().min(1).max(256), downloadReference: z.string().min(1).max(2048),
  passage: z.string().min(1),
});
const archiveVersion = z.object({ source: z.string(), native: z.string(), raw: m2Digest, url: z.string().min(1).max(2048),
  at: m2Timestamp, title: z.string(), status: z.string() });
const auditSchema = z.object({
  packageSha256: m2Digest, byKind: z.record(z.string(), z.object({ passed: z.number(), refused: z.number() })),
  byCode: z.record(z.string(), z.number()), passed: z.literal(512), refused: z.literal(75),
  rows: z.array(z.object({ index: z.number().int().positive(), kind: z.string(), verdict: z.enum(['pass', 'refused']),
    claimSha256: m2Digest, codes: z.array(z.string()) })).length(587),
});
type PersonSource = z.infer<typeof personSource>;
type FileRef = z.infer<typeof fileRef>;
type Capture = M2ValidationEvidence['captures'][number];
type Decision = M2ValidationEvidence['founderDecisions'][number];

const rowKind = (row: M2Row) => row.kind === 'commission_office_holder' || row.kind === 'commission_participant';
const captureKey = (source: Pick<Capture, 'url' | 'captureSha256' | 'capturedAt'>) =>
  publicationValueHash([source.url, source.captureSha256, source.capturedAt]);

function readJson(ref: FileRef): unknown {
  return JSON.parse(readPinnedM2File(ref));
}

function readExact(ref: FileRef, expected: string) {
  if (ref.sha256 !== expected) throw new Error('M2_BIND_SOURCE_PIN_MISMATCH');
  return readPinnedM2File(ref);
}

function archiveSources(people: FileRef, versions: FileRef) {
  const sources = personSource.array().length(23).parse(JSON.parse(readExact(people, personSourcesSha256)));
  const archived = readExact(versions, archiveVersionsSha256).trim().split('\n')
    .map(line => archiveVersion.parse(JSON.parse(line)));
  const claims = new Set(archived.map(row => publicationValueHash(
    [row.source, row.native, row.raw, row.url, row.at, row.title])));
  for (const source of sources) {
    if (!claims.has(publicationValueHash([source.sourceKey, source.nativeId, source.rawSha256,
      source.downloadReference, source.collectedAt, source.title]))) throw new Error('M2_BIND_ARCHIVE_VERSION_MISMATCH');
  }
  const commission = new Map<string, PersonSource>();
  const continuity = sources.filter(source => source.sourceKey === 'govza-notices');
  if (continuity.length !== 1 || normalizeEntityName(continuity[0].person) !== 'firoz cachalia') {
    throw new Error('M2_BIND_OFFICE_CONTINUITY_MISMATCH');
  }
  for (const source of sources) {
    if (source.sourceKey === 'madlanga-media') commission.set(normalizeEntityName(source.person), source);
  }
  if (commission.size !== 22) throw new Error('M2_BIND_COMMISSION_SOURCE_COUNT');
  return { commission, continuity: archivedSource(continuity[0]) };
}

function archivedSource(source: PersonSource): M2Row['source'] {
  const url = new URL(source.downloadReference, commissionMedia);
  if (source.sourceKey === 'madlanga-media' && url.origin !== new URL(commissionMedia).origin) {
    throw new Error('M2_BIND_COMMISSION_SOURCE_ORIGIN');
  }
  return { url: m2SourceUrl.parse(url.href), captureSha256: source.rawSha256,
    capturedAt: source.collectedAt, locator: source.title, revoked: false };
}

function bindRosterReuses(ledger: string, rows: M2Row[], evidence: M2ValidationEvidence, canonicalSnapshotSha256: string) {
  const approval = ledger.split('## Third approval')[1]?.split('## Fourth decision')[0];
  const pairs = [...(approval ?? '').matchAll(/^\| ([^|]+) \| ([^|]+) \|$/gmu)].slice(1);
  if (pairs.length !== 9 || !evidence.canonical) throw new Error('M2_BIND_ROSTER_APPROVAL_COUNT');
  return pairs.map(([, officialName, canonicalName]) => {
    const roster = rows.filter(row => row.kind === 'roster_link' && row.data.officialName === officialName);
    const owners = evidence.canonical!.entities.filter(entity => entity.type === 'person' && entity.name === canonicalName);
    if (roster.length !== 1 || roster[0].kind !== 'roster_link' || owners.length !== 1
      || owners[0].authorityKeys.length || !roster[0].data.identity.authorityKey) {
      throw new Error('M2_BIND_ROSTER_TARGET_AMBIGUOUS');
    }
    return m2IdentityReuseDecision.parse({
      authorityKey: roster[0].data.identity.authorityKey, entityId: owners[0].id, reviewedBy: 'founder',
      claimSha256: m2ClaimHash(roster[0]), canonicalSnapshotSha256, reviewedOn,
    });
  });
}

function ipidCapture(record: FileRef | undefined) {
  if (!record) return null;
  // Evidence must be a retained knowledge-library record. A document date and
  // a file mtime do not identify an acquisition time.
  const archived = z.object({ rawSha256: z.literal(ipid.captureSha256), sourceUrl: z.literal(ipid.url),
    capturedAt: m2Timestamp }).parse(readJson(record));
  return archived.capturedAt;
}

function appendCapture(captures: Map<string, Capture>, row: M2Row, claimSha256: string) {
  const { url, captureSha256, capturedAt } = row.source;
  if (!url || !captureSha256 || !capturedAt) return;
  const key = captureKey({ url, captureSha256, capturedAt });
  const prior = captures.get(key);
  if (prior && (prior.kind !== 'official_record' || prior.revoked)) throw new Error('M2_BIND_CAPTURE_CONFLICT');
  const capture = prior ?? { url, captureSha256, capturedAt, kind: 'official_record', revoked: false, claims: [] };
  capture.claims.push(claimSha256);
  captures.set(key, capture);
}

function rebindPersonDecision(row: M2Row, original: M2Row, decisions: Map<string, Decision>, captures: Map<string, Capture>) {
  const previous = original.founderReview && decisions.get(original.founderReview.decisionSha256);
  if (!previous || previous.claimSha256 !== m2ClaimHash(original) || !previous.personIdentity) {
    throw new Error('M2_BIND_PERSON_APPROVAL_MISSING');
  }
  const claimSha256 = m2ClaimHash(row);
  // Preserve the approved identity, initial reviewed claim and identity review date.
  const personIdentity = { ...previous.personIdentity, claimSha256 };
  const review = { claimSha256, reviewedOn, personIdentity };
  const decisionSha256 = publicationValueHash(review);
  decisions.delete(previous.decisionSha256);
  decisions.set(decisionSha256, { ...review, decisionSha256 });
  appendCapture(captures, row, claimSha256);
  return { ...row, founderReview: { decisionSha256, reviewedOn } };
}

export function bindM2FounderSources(input: z.infer<typeof inputSchema>, checkedAt: string) {
  const ledger = readExact(input.approvals, approvalsSha256);
  readExact(input.sourceReadme, sourceReadmeSha256);
  const archives = archiveSources(input.people, input.versions);
  const parent = m2StrictEnvelopeSchema.parse(readJson(input.package));
  const payload = m2PayloadSchema.parse(parent.payload);
  const evidence = m2ValidationEvidence.parse(readJson(input.evidence));
  const auditBefore = auditSchema.parse(readJson(input.parentAudit));
  const snapshotHash = payload.canonicalSnapshotSha256;
  if (parent.packageSha256 !== parentSha256 || publicationValueHash(payload) !== parentSha256
    || auditBefore.packageSha256 !== parentSha256 || !snapshotHash || publicationValueHash(evidence.canonical) !== snapshotHash
    || payload.rows.length !== auditBefore.rows.length
    || payload.rows.some((row, i) => m2ClaimHash(row) !== auditBefore.rows[i].claimSha256)) {
    throw new Error('M2_BIND_PARENT_MISMATCH');
  }
  const rosterReuses = bindRosterReuses(ledger, payload.rows, evidence, snapshotHash);
  const identities = [...(evidence.identityReuse ?? []), ...rosterReuses];
  if (new Set(identities.map(row => row.authorityKey)).size !== identities.length
    || new Set(identities.map(row => row.entityId)).size !== identities.length) throw new Error('M2_BIND_DUPLICATE_ROSTER_REUSE');
  const decisions = new Map(evidence.founderDecisions.map(decision => [decision.decisionSha256, decision]));
  const captures = new Map(evidence.captures.map(source => [captureKey(source), source]));
  const capturedAt = ipidCapture(input.ipidLibraryRecord);
  const rebound = new Map<number, string>();
  const matched = new Set<string>();
  const rows = payload.rows.map((row, index): M2Row => {
    if (rowKind(row)) {
      const name = normalizeEntityName(row.data.name);
      const source = archives.commission.get(name);
      if (!source || matched.has(name) || row.source.captureSha256) throw new Error('M2_BIND_COMMISSION_CLAIM_MISMATCH');
      matched.add(name);
      rebound.set(index + 1, 'Commission role with retained official capture');
      return rebindPersonDecision({ ...row, source: archivedSource(source) }, row, decisions, captures);
    }
    if (row.kind === 'office_fact' && normalizeEntityName(row.data.personName) === 'firoz cachalia') {
      if (row.data.status !== 'acting' || !row.data.identity.canonicalId) throw new Error('M2_BIND_OFFICE_APPROVAL_MISMATCH');
      rebound.set(index + 1, capturedAt ? 'Acting office with primary capture' : 'Acting office held for primary capture time');
      return rebindPersonDecision({ ...row, source: { url: ipid.url, captureSha256: ipid.captureSha256,
        locator: ipid.locator, capturedAt, revoked: false },
        data: { ...row.data, office: 'Acting Minister of Police', reverifiedOn: reviewedOn } }, row, decisions, captures);
    }
    return row;
  });
  if (matched.size !== 22 || rebound.size !== 23) throw new Error('M2_BIND_REVIEW_COUNT');
  const newPayload = m2PayloadSchema.parse({ ...payload, rows });
  const envelope = { payload: newPayload, packageSha256: publicationValueHash(newPayload) };
  const trustedEvidence = m2ValidationEvidence.parse({
    ...evidence, captures: [...captures.values()], founderDecisions: [...decisions.values()], identityReuse: identities,
  });
  const audit = validateM2Publication(envelope, { expectedPackageSha256: envelope.packageSha256, evidence: trustedEvidence, checkedAt });
  if (audit.code) throw new Error(audit.code);
  const rosterClaims = new Set(rosterReuses.map(row => row.claimSha256));
  const rosterAuthorities = new Set(rosterReuses.map(row => row.authorityKey));
  const differences = audit.rows.flatMap((after, i) => {
    const before = auditBefore.rows[i];
    if (before.kind !== after.kind || before.index !== after.index) throw new Error('M2_BIND_AUDIT_ROW_DRIFT');
    if (before.claimSha256 === after.claimSha256 && before.verdict === after.verdict
      && publicationValueHash(before.codes) === publicationValueHash(after.codes)) return [];
    const row = rows[i];
    let reason = rebound.get(after.index);
    if (rosterClaims.has(after.claimSha256)) reason = 'Founder-confirmed roster reuse';
    if (row.kind === 'cabinet_entry' && row.data.parliamentKey && rosterAuthorities.has(row.data.parliamentKey)) {
      reason = 'Cabinet prerequisite cleared by confirmed roster reuse';
    }
    return [{ index: after.index, kind: after.kind, reason: reason ?? 'Unexpected change',
      before: { verdict: before.verdict, codes: before.codes }, after: { verdict: after.verdict, codes: after.codes } }];
  });
  const reboundClaims = new Set([...rebound.keys()].map(index => m2ClaimHash(rows[index - 1])));
  const founderBindings = { version: 'm2-source-bindings-v1', approvalsSha256, reviewedOn,
    parentPackageSha256: parentSha256, rosterReuses,
    personDecisions: [...decisions.values()].filter(decision => decision.personIdentity && reboundClaims.has(decision.claimSha256)),
    office: { primary: { ...ipid, capturedAt }, continuity: archives.continuity } };
  return { envelope, trustedEvidence, audit, founderBindings, changes: { before: {
    passed: auditBefore.passed, refused: auditBefore.refused, byKind: auditBefore.byKind, byCode: auditBefore.byCode,
  }, after: { passed: audit.passed, refused: audit.refused, byKind: audit.byKind, byCode: audit.byCode }, differences } };
}

function main() {
  const [inputPath, inputHash, checkedAt, outputDir] = process.argv.slice(2);
  if (!inputPath || !inputHash || !checkedAt || !outputDir) throw new Error('M2_BIND_ARGUMENTS_REQUIRED');
  const input = inputSchema.parse(readJson({ path: resolve(inputPath), sha256: m2Digest.parse(inputHash) }));
  const result = bindM2FounderSources(input, m2Timestamp.parse(checkedAt));
  mkdirSync(outputDir, { mode: 0o700 });
  const outputs = { 'admission-package.json': result.envelope, 'trusted-evidence.json': result.trustedEvidence,
    'admission-validation.json': result.audit, 'founder-bindings.json': result.founderBindings, 'changes.json': result.changes };
  for (const [name, value] of Object.entries(outputs)) {
    writeFileSync(join(outputDir, name), JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  }
  const unexpected = result.changes.differences.filter(row => row.reason === 'Unexpected change').length;
  console.log(JSON.stringify({ packageSha256: result.envelope.packageSha256, passed: result.audit.passed,
    refused: result.audit.refused, changed: result.changes.differences.length, unexpected }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { main(); } catch (error) {
    const code = error instanceof Error && /^M2_[A-Z_]+$/u.test(error.message) ? error.message : 'M2_BIND_FAILED';
    console.error(code);
    process.exitCode = 1;
  }
}
