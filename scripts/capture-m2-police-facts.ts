#!/usr/bin/env tsx
import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { m2Digest, m2SourceUrl, m2Timestamp } from '../lib/entities/m2-publication-contract';
import { safeRemoteFetch } from '../lib/http/safe-remote-fetch';
import { MAX_REMOTE_DOCUMENT_BYTES } from '../lib/knowledge/limits';
import { sha256 } from '../lib/official-documents/catalogues';
import { readPinnedM2File } from './build-m2-admission-evidence';
import { CAPTURE_DELAY_MS, CAPTURE_USER_AGENT } from './capture-institutions';
import { robotsAllowsCapture } from './lib/institution-robots';

export const ipidReport = {
  url: 'https://www.gov.za/sites/default/files/gcis_document/202511/independent-police-investigative-directorate-annual-report-2024-2025.pdf',
  sha256: 'f1b0e9f70c3c22a9d9aebf503abd005ada569502f804f7c7e34080315d77d994',
  locator: 'Foreword by the Minister, PDF page 8',
  documentDate: '2025-09-23',
} as const;
// Historical PDF replay only. This advisory describes leave and cannot establish suspension.
export const historicalLeaveAdvisory = {
  publisher: 'Madlanga Commission',
  title: 'Madlanga-Commission_Media-Advisory_Mchunu-Testimony',
  publicationDate: '2025-12-01',
  url: 'https://criminaljusticecommission.org.za/media',
  originalSha256: '9aa3b9d802ddd61e715032104e2e909e35871e2a8c823750f23c0040e2ae50a1',
  physicalPage: 1,
  passage: 'Mr Senzo Mchunu, the Minister of Police who is\non a leave of absence',
} as const;
const commissionLedgerSha256 = 'd75356074cf9f89e1ea30be2d5497e3c10872182aee956178303cd64df1afd38';
export const policeFactKey = z.enum(['acting', 'suspended']);
type Key = z.infer<typeof policeFactKey>;
const fileRef = z.strictObject({ path: z.string().refine(isAbsolute), sha256: m2Digest });
const robotRef = fileRef.extend({ url: m2SourceUrl, status: z.literal(200), retrievedAt: m2Timestamp });
const inputSchema = z.strictObject({
  commissionLedger: fileRef,
  robots: z.partialRecord(policeFactKey, robotRef),
  suspensionDownload: m2SourceUrl.optional(),
});
const targetSchema = z.strictObject({ url: m2SourceUrl, sha256: m2Digest, locator: z.string().min(1), documentDate: z.iso.date() });
export const policeCaptureSchema = targetSchema.extend({
  kind: policeFactKey, capturedAt: m2Timestamp, bytes: z.number().int().positive().max(MAX_REMOTE_DOCUMENT_BYTES),
  robots: robotRef.omit({ path: true }),
});
export type PoliceCapture = z.infer<typeof policeCaptureSchema>;

function suspensionReport(ledger: z.infer<typeof fileRef>, directDownload?: string) {
  const document = historicalLeaveAdvisory;
  if (ledger.sha256 !== commissionLedgerSha256) throw new Error('M2_POLICE_SOURCE_LEDGER_INVALID');
  const portal = new URL(document.url);
  const references = new Set<string>();
  for (const line of readPinnedM2File(ledger).trim().split('\n')) {
    const row = z.object({ source: z.string(), raw: m2Digest, url: z.string(), status: z.string(), pages: z.unknown() }).parse(JSON.parse(line));
    if (row.source !== 'madlanga-media' || row.raw !== document.originalSha256 || row.status !== 'ready_for_review') continue;
    const pages = z.array(z.object({ physical_page: z.number(), text: z.string() })).parse(row.pages);
    if (pages.some(page => page.physical_page === document.physicalPage && page.text.includes(document.passage))) {
      references.add(row.url);
    }
  }
  if (references.size !== 1) throw new Error('M2_POLICE_SOURCE_AMBIGUOUS');
  // The archived path is a private storage reference. The collector normally
  // exchanges it for a signed URL with a separate POST.
  if (!directDownload) throw new Error('M2_POLICE_DIRECT_DOWNLOAD_REQUIRED');
  const download = new URL(directDownload);
  if (![portal.origin, new URL(ipidReport.url).origin].includes(download.origin) || download.search
    || !download.pathname.toLowerCase().endsWith('.pdf')) throw new Error('M2_POLICE_DIRECT_DOWNLOAD_INVALID');
  return targetSchema.parse({ url: download.href, sha256: document.originalSha256, locator: 'Media advisory, PDF page ' + document.physicalPage,
    documentDate: document.publicationDate });
}

function verifyRobots(ref: z.infer<typeof robotRef> | undefined, target: string) {
  if (!ref) throw new Error('M2_POLICE_ROBOTS_RECEIPT_REQUIRED');
  if (ref.url !== new URL('/robots.txt', target).href) throw new Error('M2_POLICE_ROBOTS_ORIGIN_MISMATCH');
  const bytes = readFileSync(ref.path);
  if (bytes.length > 500 * 1024 || sha256(bytes) !== ref.sha256 || !robotsAllowsCapture(bytes, [target])) {
    throw new Error('M2_POLICE_ROBOTS_REFUSED');
  }
  return robotRef.omit({ path: true }).parse({ url: ref.url, sha256: ref.sha256, status: ref.status, retrievedAt: ref.retrievedAt });
}

export function readPoliceCapture(directory: string, key: Key) {
  const receipt = policeCaptureSchema.parse(JSON.parse(readFileSync(join(directory, key + '.receipt.json'), 'utf8')));
  const path = join(directory, key + '.pdf');
  const info = lstatSync(path);
  if (receipt.kind !== key || !info.isFile() || info.size !== receipt.bytes || sha256(readFileSync(path)) !== receipt.sha256) {
    throw new Error('M2_POLICE_CAPTURE_INTEGRITY');
  }
  return receipt;
}

async function main() {
  const [mode, rawKey, inputPath, inputSha256, out] = process.argv.slice(2);
  if (!['plan', 'capture'].includes(mode) || !inputPath || !inputSha256 || !out || !isAbsolute(out)) {
    throw new Error('M2_POLICE_CAPTURE_ARGUMENTS_REQUIRED');
  }
  const key = policeFactKey.parse(rawKey);
  const input = inputSchema.parse(JSON.parse(readPinnedM2File({ path: resolve(inputPath), sha256: m2Digest.parse(inputSha256) })));
  const target = key === 'acting' ? ipidReport : suspensionReport(input.commissionLedger, input.suspensionDownload);
  const robots = verifyRobots(input.robots[key], target.url);
  if (mode === 'plan') {
    console.log(JSON.stringify({ kind: key, robots, requestLimit: 1, redirects: 0 }));
    return;
  }
  const directory = lstatSync(out);
  if (!directory.isDirectory() || (directory.mode & 0o777) !== 0o700) throw new Error('M2_POLICE_PRIVATE_CAPTURE_REQUIRED');
  if (key === 'suspended') {
    const primary = readPoliceCapture(out, 'acting');
    if (primary.url !== ipidReport.url || primary.sha256 !== ipidReport.sha256) throw new Error('M2_POLICE_IPID_HASH_MISMATCH');
    await sleep(CAPTURE_DELAY_MS);
  }
  writeFileSync(join(out, key + '.attempt.json'), JSON.stringify({ kind: key, startedAt: new Date().toISOString() }) + '\n',
    { flag: 'wx', mode: 0o600 });
  const response = await safeRemoteFetch(target.url, { userAgent: CAPTURE_USER_AGENT, redirect: 'manual',
    maxBytes: MAX_REMOTE_DOCUMENT_BYTES, totalTimeoutMs: 30_000 });
  const capturedAt = new Date().toISOString();
  if (response.status !== 200 || response.finalUrl !== target.url) throw new Error('M2_POLICE_CAPTURE_HTTP_FAILED');
  const observedSha256 = sha256(response.body);
  writeFileSync(join(out, key + '.pdf'), response.body, { flag: 'wx', mode: 0o600 });
  if (observedSha256 !== target.sha256) {
    console.error(JSON.stringify({ kind: key, observedSha256 }));
    throw new Error(key === 'acting' ? 'M2_POLICE_IPID_HASH_MISMATCH' : 'M2_POLICE_SUPPORTING_DOCUMENT_CHANGED');
  }
  if (response.body.subarray(0, 5).toString() !== '%PDF-') throw new Error('M2_POLICE_CAPTURE_NOT_PDF');
  const receipt = policeCaptureSchema.parse({ ...target, kind: key, capturedAt, bytes: response.body.length, robots });
  writeFileSync(join(out, key + '.receipt.json'), JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify({ kind: key, sha256: observedSha256, capturedAt, bytes: response.body.length }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => {
    console.error(error instanceof Error && /^[A-Z][A-Z0-9_]+$/u.test(error.message) ? error.message : 'M2_POLICE_CAPTURE_FAILED');
    process.exitCode = 1;
  });
}
