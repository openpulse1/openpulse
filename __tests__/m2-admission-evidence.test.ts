import { mkdtempSync, readFileSync, writeFileSync, unlinkSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { buildM2AdmissionEvidence, type AdmissionInput } from '@/lib/entities/m2-admission-evidence';
import { buildReviewedM2 } from '@/lib/entities/m2-reviewed-package';
import { publicationValueHash } from '@/lib/entities/publication-package';
import { sha256 } from '@/lib/entities/discovery';
import { readPinnedM2File } from '../scripts/build-m2-admission-evidence';
import { captureDirectories, directoryCapturePlan } from '../scripts/capture-m2-directories';

function section(heading: string, columns: string[], rows: string[][]) {
  const cells = (values: string[]) => '|' + values.join('|') + '|';
  return ['## ' + heading, cells(columns), cells(columns.map(() => '---')), ...rows.map(cells)].join('\n');
}

function draft() {
  const numbered = (length: number, make: (n: number) => string[]) => Array.from({ length }, (_, index) => make(index + 1));
  return [
    section('The body', ['Field', 'Value (as stated)', 'Source'], [['Official name', 'Example Commission', 'Notice']]),
    section('Office holders of the commission', ['Person', 'Role (as stated)', 'Dates', 'Source'],
      [...numbered(6, n => ['Person ' + n, 'Office', 'Unknown', 'Notice']), ['Law Firm', 'Attorneys for the commission', 'Unknown', 'Notice']]),
    section('Witnesses and persons of interest named by the commission', ['Person', 'Relationship to the commission (as stated)', 'Other facts stated', 'Source'],
      [['Marius van der Merwe', 'testified as Witness D', '—', 'Statement'], ...numbered(15, n => ['Witness ' + n, 'Witness', '—', 'Statement'])]),
    section('Matters (each separate unless a source links them)', ['#', 'Matter', 'Stated facts', 'Source'],
      numbered(13, n => ['MM' + n, 'Candidate ' + n, 'Reviewed', 'Notice'])),
    section('Relationships (fixed vocabulary, as stated)', ['Subject', 'Relationship', 'Object', 'Source'],
      [['Example Witness', 'testified at', 'Example Commission', 'Notice']]),
  ].join('\n\n');
}

function fixture(): AdmissionInput {
  const historical: AdmissionInput['historical'] = {
    roster: [
      { row: 2, name: 'Senzo Mchunu', party: 'ANC', house: 'National Assembly' },
      { row: 3, name: 'Jack Bloom', party: 'Democratic Alliance (DA)', house: 'National Assembly' },
    ],
    directory: '<h1>All Members</h1><group-details member-count="2" members=\'' + JSON.stringify({ all: [
      { id: 5861, full_name: 'Senzo Mchunu', party: 'ANC', province: '', national: 0 },
      { id: 9728, full_name: 'Jack Brian Bloom', party: 'DA', province: '', national: 1 },
    ] }) + '\'></group-details>',
    parliamentRetrievedAt: '2026-11-25T01:00:00Z',
    tiers: [{ version: 'parliament-reviewed-matches-v1', accepted: [{
      row: 3, house: 'National Assembly', roster_name: 'Jack Bloom', official_name: 'Jack Brian Bloom', authority_id: '9728',
      reviewed_by: 'founder', reviewed_at: '2026-11-25', tier: 'A', rationale: 'Checked original register',
    }] }, { version: 'parliament-reviewed-matches-v1', accepted: [] }],
    gapProposals: [{ row: 3, house: 'National Assembly', roster_name: 'Jack Bloom', party: 'Democratic Alliance (DA)', tier: 'A' }],
    cabinet: readFileSync(new URL('./fixtures/cabinet-connector/directory.html', import.meta.url), 'utf8'),
    cabinetRetrievedAt: '2026-11-25T01:01:00Z',
    madlangaDraft: draft(),
  };
  const frozen = buildReviewedM2(historical);
  return {
    rehearsal: frozen,
    historical,
    frozenCrosswalks: { parliament: { rowHash: frozen.replay.parliament, fileSha256: sha256('parliament') },
      cabinet: { rowHash: frozen.replay.cabinet, fileSha256: sha256('cabinet') } },
    decisionFile: { version: 'm2-founder-decisions-v1', decisions: [], crosswalks: [] },
    snapshot: { entities: [], anchors: [], revisions: [] },
    checkedAt: '2026-12-08T08:00:00Z',
  };
}

describe('Milestone 2 evidence admission', () => {
  it('refuses changed bytes even if the JSON is still valid', () => {
    const directory = mkdtempSync(join(tmpdir(), 'openpulse-m2-admission-'));
    const path = join(directory, 'receipt.json');
    try {
      writeFileSync(path, '{"value": 1}');
      expect(readPinnedM2File({ path, sha256: sha256('{"value": 1}') })).toBe('{"value": 1}');
      expect(() => readPinnedM2File({ path, sha256: sha256('{"value": 2}') })).toThrow('M2_FILE_HASH_MISMATCH');
    } finally { unlinkSync(path); rmdirSync(directory); }
  });

  it('refuses a recomputed rehearsal hash if the row no longer matches the archived claim', () => {
    const input = fixture();
    input.rehearsal.payload.parliament.linked[0].officialName = 'Changed Name';
    input.rehearsal.packageSha256 = publicationValueHash(input.rehearsal.payload);
    expect(() => buildM2AdmissionEvidence(input)).toThrow('M2_HISTORICAL_CLAIM_MISMATCH');
  });

  it('refuses a founder approval with a claim hash absent from the verified candidate', () => {
    const input = fixture();
    input.decisionFile = { version: 'm2-founder-decisions-v1', crosswalks: [], decisions: [
      { claimSha256: sha256('changed claim'), reviewedOn: '2026-12-08', reviewedBy: 'founder' },
    ] };
    expect(() => buildM2AdmissionEvidence(input)).toThrow('M2_DECISION_CLAIM_MISMATCH');
  });

  it('queues undated decisions, retains an exact dated tier decision, and rebinds the current Police review date', () => {
    const result = buildM2AdmissionEvidence(fixture());
    expect(result.evidence.captures).toEqual([]);
    expect(result.evidence.founderDecisions.map(row => row.reviewedOn)).toEqual(['2026-11-25', '2026-12-08', '2026-12-08']);
    expect(result.reviewQueue.some(row => row.row.kind === 'roster_link' && row.codes.includes('FOUNDER_REVIEW_MISSING'))).toBe(true);
    expect(result.audit.byCode.CAPTURE_EXPIRED).toBeGreaterThan(0);
    expect(result.audit.rows.find(row => row.kind === 'office_fact')).toMatchObject({ officeReviewCurrent: true });
    expect(result.audit.byCode.FOUNDER_REVIEW_DATE_INVALID).toBeUndefined();
  });

  it('builds fresh capture receipts without transplanting a historical founder decision onto a new claim', () => {
    const input = fixture();
    input.fresh = { ...input.historical, parliamentRetrievedAt: '2026-12-08T00:00:00Z', cabinetRetrievedAt: '2026-12-08T00:00:01Z' };
    const result = buildM2AdmissionEvidence(input);
    expect(result.evidence.captures).toHaveLength(2);
    expect(result.evidence.founderDecisions).toHaveLength(2);
    expect(result.audit.byCode.CAPTURE_EXPIRED).toBeUndefined();
    const row = result.reviewQueue.find(row => row.row.kind === 'roster_link')!;
    input.decisionFile = { version: 'm2-founder-decisions-v1', crosswalks: [], decisions: [
      { claimSha256: row.claimSha256, reviewedOn: '2026-12-08', reviewedBy: 'founder' },
    ] };
    expect(buildM2AdmissionEvidence(input).audit.passed).toBe(1);
  });

  it('refuses a proposed refresh at the seven-day expiry boundary', () => {
    const input = fixture();
    input.fresh = { ...input.historical, parliamentRetrievedAt: '2026-12-01T08:00:00Z', cabinetRetrievedAt: '2026-12-08T00:00:01Z' };
    expect(() => buildM2AdmissionEvidence(input)).toThrow('M2_REFRESH_CAPTURE_STALE_OR_FUTURE');
  });

  it('keeps the capture plan bounded and never calls the fetcher without typed confirmation', async () => {
    const fetch = vi.fn();
    expect(directoryCapturePlan).toMatchObject({ maxRequests: 4, redirects: 0, delayMs: 2000 });
    await expect(captureDirectories('/unused', 'no', fetch)).rejects.toThrow('M2_CAPTURE_NOT_CONFIRMED');
    expect(fetch).not.toHaveBeenCalled();
  });
});
