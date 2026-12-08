import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { m2CommissionInput, type M2CommissionInput } from '../../lib/entities/m2-remaining-blocks';

type Ref = { path: string; sha256: string };
const official = [
  ['R269/2025', 'https://www.gov.za/sites/default/files/gcis_document/202507/53048rg11855proc269.pdf'],
  ['320/2026', 'https://justice.gov.za/legislation/notices/2026/20260609-gg54818-r320-Commission-Madlanga-Amendment-Term.pdf'],
  ['330/2026', 'https://www.justice.gov.za/legislation/notices/2026/20260804-gg55133gon330-Commission-Madlanga-TORamendment.pdf'],
  ['352/2026', 'https://www.gov.za/sites/default/files/gcis_document/202610/55524pro352.pdf'],
] as const;
const checksum = /^[a-f0-9]{64}$/u;
const receiptLine = z.tuple([z.iso.datetime({ offset: true }), z.url(), z.literal('200 application/pdf'), z.string().regex(checksum)]);
const matterHeader = 'matter,title,proposed_anchor_type,proposed_anchor,official_source_candidate,source_held_locally,founder_verdict,notes';

function csvRows(raw: string) {
  const rows: string[][] = [];
  let row: string[] = [];
  const field = /"((?:""|[^"])*)"|([^",\r\n]*)/y;
  let cursor = 0;
  while (cursor <= raw.length) {
    field.lastIndex = cursor;
    const match = field.exec(raw);
    if (!match) throw new Error('M2_MATTER_CSV_INVALID');
    row.push(match[1] === undefined ? match[2] : match[1].replaceAll('""', '"'));
    cursor = field.lastIndex;
    if (raw[cursor] === ',') {
      cursor++;
      continue;
    }
    if (raw[cursor] === '\r' && raw[cursor + 1] === '\n') cursor++;
    if (cursor < raw.length && raw[cursor] !== '\n') throw new Error('M2_MATTER_CSV_INVALID');
    rows.push(row);
    if (cursor >= raw.length - 1) return rows;
    cursor++;
    row = [];
  }
  return rows;
}

function textOf(bytes: Buffer) {
  const text = spawnSync('/usr/bin/pdftotext', ['-layout', '-', '-'], { input: bytes, encoding: 'utf8', timeout: 20_000, maxBuffer: 2_000_000 });
  if (text.error || text.status !== 0) throw new Error('M2_PROCLAMATION_TEXT_UNVERIFIED');
  return text.stdout.replace(/\s+/gu, ' ');
}

export function readCommissionArchive(files: { receipts: Ref; sums: Ref; proposals: Ref },
  readText: (ref: Ref) => string, readBytes: (ref: Ref) => Buffer): M2CommissionInput {
  const receipts = readText(files.receipts).trim().split(/\r?\n/u).map(line => receiptLine.parse(line.split('\t')));
  const expected = new Set(readText(files.sums).trim().split(/\r?\n/u));
  if (receipts.length !== official.length || expected.size !== official.length) throw new Error('M2_PROCLAMATION_RECEIPTS_INCOMPLETE');
  const proclamations = official.map(([reference, url]) => {
    const matching = receipts.filter(row => row[1] === url);
    if (matching.length !== 1) throw new Error('M2_PROCLAMATION_RECEIPTS_INCOMPLETE');
    const [capturedAt, , , captureSha256] = matching[0];
    const basename = captureSha256 + '.bin';
    if (!expected.has(captureSha256 + '  ' + basename)) throw new Error('M2_PROCLAMATION_CHECKSUM_MISMATCH');
    const bytes = readBytes({ path: join(dirname(files.receipts.path), basename), sha256: captureSha256 });
    if (!bytes.subarray(0, 5).equals(Buffer.from('%PDF-')) || createHash('sha256').update(bytes).digest('hex') !== captureSha256) {
      throw new Error('M2_PROCLAMATION_CHECKSUM_MISMATCH');
    }
    if (reference === 'R269/2025' && !/appoint a Judicial Commission of Inquiry into criminality, political interference and corruption in the criminal justice system/iu.test(textOf(bytes))) {
      throw new Error('M2_PROCLAMATION_TEXT_UNVERIFIED');
    }
    if (reference === '352/2026' && !/298 of 2025, No\. 312 of 2026, No\. 320 of 2026 and No\. 330 of 2026/iu.test(textOf(bytes))) {
      throw new Error('M2_PROCLAMATION_TEXT_UNVERIFIED');
    }
    return { reference, url, captureSha256, capturedAt };
  });
  const [header, ...rows] = csvRows(readText(files.proposals));
  if (header.join(',') !== matterHeader || rows.some(row => row.length !== header.length)) throw new Error('M2_MATTER_CSV_INVALID');
  const matters = rows.map(row => Object.fromEntries(header.map((key, index) => [key, row[index]])));
  return m2CommissionInput.parse({ proclamations, matters });
}
