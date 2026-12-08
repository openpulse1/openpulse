import { mkdtempSync, readFileSync, writeFileSync, unlinkSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { buildM2AdmissionEvidence, type AdmissionInput } from '@/lib/entities/m2-admission-evidence';
import { parseParliamentDirectory } from '@/lib/entities/connectors/parliament';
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

function refresh(input: AdmissionInput) {
  return { ...input.historical, parliamentRetrievedAt: '2026-12-08T00:00:00Z', cabinetRetrievedAt: '2026-12-08T00:00:01Z' };
}

describe('Milestone 2 decision carry-forward', () => {
  it('requires separate dated approval for the carried list and the exact roster list', () => {
    const input = fixture();
    input.fresh = refresh(input);
    const previous = buildM2AdmissionEvidence({ ...input, fresh: undefined });
    input.prior = { package: previous.envelope, evidence: previous.evidence };
    const prepared = buildM2AdmissionEvidence(input);
    const batches = prepared.carryForward!.batches;
    expect(batches.CARRY_FORWARD.count).toBe(1);
    expect(batches.EXACT_ROSTER.count).toBe(1);
    expect(prepared.audit.passed).toBe(0);

    input.decisionFile = { version: 'm2-founder-decisions-v1', decisions: [], crosswalks: [], batches: [{
      kind: 'CARRY_FORWARD', listSha256: batches.CARRY_FORWARD.listSha256, reviewedBy: 'founder', reviewedOn: '2026-12-08',
    }] };
    const admitted = buildM2AdmissionEvidence(input);
    expect(admitted.audit.byKind.roster_link).toEqual({ passed: 1, refused: 1 });
    expect(admitted.evidence.founderDecisions).toContainEqual(expect.objectContaining({
      claimSha256: batches.CARRY_FORWARD.claims[0], batch: expect.objectContaining({ kind: 'CARRY_FORWARD' }),
    }));
  });

  it('refuses changed batch list hashes even if every underlying claim is unchanged', () => {
    const input = fixture();
    input.fresh = refresh(input);
    input.decisionFile = { version: 'm2-founder-decisions-v1', decisions: [], crosswalks: [], batches: [{
      kind: 'EXACT_ROSTER', listSha256: sha256('different list'), reviewedBy: 'founder', reviewedOn: '2026-12-08',
    }] };
    expect(() => buildM2AdmissionEvidence(input)).toThrow('M2_BATCH_LIST_HASH_MISMATCH');
  });

  it('reports old and new data when a reviewed member changes party, and invalidates a previously prepared batch', () => {
    const input = fixture();
    input.fresh = refresh(input);
    const original = buildM2AdmissionEvidence(input).carryForward!.batches.CARRY_FORWARD;
    input.fresh.directory = input.fresh.directory.replace('"party":"DA"', '"party":"Other party"');
    const result = buildM2AdmissionEvidence(input);
    expect(result.carryForward?.membershipDrift).toMatchObject([{ before: { party: 'DA' }, after: { party: 'Other party' } }]);
    expect(result.carryForward?.changes.find(row => row.before?.row.kind === 'roster_link'
      && row.before.row.data.matchTier === 'A')).toMatchObject({
      status: 'CHANGED', before: { row: { kind: 'roster_link' } }, after: { row: { kind: 'roster_gap', data: { tier: null } } },
    });
    input.decisionFile = { version: 'm2-founder-decisions-v1', decisions: [], crosswalks: [], batches: [{
      kind: 'CARRY_FORWARD', listSha256: original.listSha256, reviewedBy: 'founder', reviewedOn: '2026-12-08',
    }] };
    expect(() => buildM2AdmissionEvidence(input)).toThrow('M2_BATCH_LIST_HASH_MISMATCH');
  });

  it('reports a changed Cabinet portfolio and replaced directory authority as changes', () => {
    const input = fixture();
    input.fresh = refresh(input);
    input.fresh.cabinet = input.fresh.cabinet.replace('Water and Sanitation: 2', 'New Portfolio: 2');
    input.fresh.directory = input.fresh.directory.replace('"id":9728', '"id":9999');
    const report = buildM2AdmissionEvidence(input).carryForward!;
    expect(report.membershipDrift).toEqual(expect.arrayContaining([
      expect.objectContaining({ before: expect.objectContaining({ full_name: 'Jack Brian Bloom' }), after: null }),
      expect.objectContaining({ before: null, after: expect.objectContaining({ full_name: 'Jack Brian Bloom' }) }),
    ]));
    expect(report.changes.find(row => row.status === 'CHANGED' && row.after?.row.kind === 'cabinet_entry')).toMatchObject({
      after: { row: { data: expect.objectContaining({ portfolio: 'New Portfolio' }) } },
    });
  });

  it('binds a founder identity decision to the planned target, snapshot and exact current claim', () => {
    const input = fixture();
    input.fresh = refresh(input);
    input.snapshot = { entities: [{ id: '0fc6861a-3124-4b17-b9b7-e9cdf5d33331', name: 'Senzo Mchunu', type: 'person',
      aliases: [], authorityKeys: [] }], anchors: [], revisions: [] };
    const prepared = buildM2AdmissionEvidence(input);
    const [plan] = prepared.identityPlan.reuse;
    expect(plan).toMatchObject({ basis: 'official_name' });
    expect(prepared.identityPlan.people.find(row => row.name === 'Senzo Mchunu' && row.kind === 'office_fact')).toMatchObject({
      proposedId: null, codes: ['CANONICAL_REVIEW_REQUIRED'],
    });
    const reuse = { authorityKey: plan.authorityKey, claimSha256: plan.claimSha256, entityId: plan.entityId,
      canonicalSnapshotSha256: publicationValueHash(input.snapshot), reviewedBy: 'founder', reviewedOn: '2026-12-08' };
    input.decisionFile = { version: 'm2-founder-decisions-v1', decisions: [], crosswalks: [], identityReuse: [reuse],
      batches: [{ kind: 'EXACT_ROSTER', listSha256: prepared.carryForward!.batches.EXACT_ROSTER.listSha256,
        reviewedBy: 'founder', reviewedOn: '2026-12-08' }] };
    expect(buildM2AdmissionEvidence(input).audit.byKind.roster_link.passed).toBe(1);
    reuse.claimSha256 = sha256('changed current claim');
    expect(() => buildM2AdmissionEvidence(input)).toThrow('M2_IDENTITY_REUSE_MISMATCH');
  });
});

function refreeze(input: AdmissionInput) {
  const frozen = buildReviewedM2(input.historical);
  input.rehearsal = frozen;
  input.frozenCrosswalks.parliament.rowHash = frozen.replay.parliament;
  input.frozenCrosswalks.cabinet.rowHash = frozen.replay.cabinet;
}

describe('Milestone 2 remaining blocks', () => {
  it('requires an admitted roster key for Cabinet and rejects a changed batch digest', () => {
    const input = fixture();
    input.historical.cabinet = input.historical.cabinet.replace(
      'Mchunu, Senzo , Mr</a></span></span><span class="views-field-field-organisation"><span class="field-content"></span>',
      'Mchunu, Senzo , Mr</a></span></span><span class="views-field-field-organisation"><span class="field-content">Police [ Ministry of ]</span>',
    );
    refreeze(input);
    input.fresh = refresh(input);
    input.remaining = {};
    const original = buildM2AdmissionEvidence(input);
    expect(original.remaining?.batches.CABINET.count).toBe(0);
    const rosterDecision = { kind: 'EXACT_ROSTER', listSha256: original.carryForward!.batches.EXACT_ROSTER.listSha256,
      reviewedBy: 'founder', reviewedOn: '2026-12-08' };
    const file = { version: 'm2-founder-decisions-v1', decisions: [], crosswalks: [], batches: [rosterDecision] };
    input.decisionFile = file;
    const checked = buildM2AdmissionEvidence(input);
    expect(checked.remaining?.batches.CABINET.count).toBe(1);
    expect(checked.audit.byKind.cabinet_entry.passed).toBe(0);
    const batch = { ...rosterDecision, kind: 'CABINET', listSha256: sha256('different Cabinet list') };
    file.batches.push(batch);
    expect(() => buildM2AdmissionEvidence(input)).toThrow('M2_BATCH_LIST_HASH_MISMATCH');
    batch.listSha256 = checked.remaining!.batches.CABINET.listSha256;
    expect(buildM2AdmissionEvidence(input).audit.byKind.cabinet_entry.passed).toBe(1);

    input.fresh.cabinet = input.fresh.cabinet.replace('Police [ Ministry of ]', 'Other Portfolio [ Ministry of ]');
    expect(() => buildM2AdmissionEvidence(input)).toThrow('M2_BATCH_LIST_HASH_MISMATCH');
  });

  it('records a missing directory member as a dated departure observation only', () => {
    const input = fixture();
    input.fresh = refresh(input);
    input.remaining = {};
    const names = parseParliamentDirectory(input.fresh.directory).filter(row => row.full_name !== 'Jack Brian Bloom');
    input.fresh.directory = '<h1>All Members</h1><group-details member-count="1" members=\'' + JSON.stringify({ all: names }) + '\'></group-details>';
    const draft = buildM2AdmissionEvidence(input);
    const [row] = draft.remaining!.departures;
    expect(row).toMatchObject({ kind: 'roster_departure', source: { capturedAt: input.fresh.parliamentRetrievedAt },
      data: { status: 'left_directory', lastPresent: { capturedAt: input.historical.parliamentRetrievedAt } } });
    expect(draft.envelope.payload.rows.some(item => item.kind === 'roster_link' && item.data.officialName === 'Jack Brian Bloom')).toBe(false);
    expect(draft.audit.byKind.roster_departure.passed).toBe(0);
    input.decisionFile = { version: 'm2-founder-decisions-v1', decisions: [], crosswalks: [], batches: [{
      kind: 'DIRECTORY_DEPARTURES', listSha256: draft.remaining!.batches.DIRECTORY_DEPARTURES.listSha256,
      reviewedBy: 'founder', reviewedOn: '2026-12-08',
    }] };
    expect(buildM2AdmissionEvidence(input).audit.byKind.roster_departure).toEqual({ passed: 1, refused: 0 });
  });

  it('uses the proclamation for MM1 and retains MM2 as an unresolved location', () => {
    const input = fixture();
    input.fresh = refresh(input);
    const proclamations = ['R269/2025', '320/2026', '330/2026', '352/2026'].map(reference => ({
      reference, url: 'https://example.org/' + reference, captureSha256: sha256(reference), capturedAt: '2026-12-08T00:00:00Z',
    }));
    const matters = Array.from({ length: 13 }, (_, i) => ({ matter: 'MM' + (i + 1), title: 'Candidate',
      proposed_anchor_type: 'case', proposed_anchor: 'proposed reference', official_source_candidate: 'court record',
      source_held_locally: '', founder_verdict: i === 1 ? 'unsure: location' : '', notes: '',
    }));
    input.remaining = { commission: { proclamations, matters } };
    const built = buildM2AdmissionEvidence(input);
    const mm1 = built.envelope.payload.rows.find(row => row.kind === 'matter_candidate' && row.data.reviewReference === 'MM1');
    const mm2 = built.envelope.payload.rows.findIndex(row => row.kind === 'matter_candidate' && row.data.reviewReference === 'MM2');
    expect(mm1).toMatchObject({ data: { anchor: { reference: 'Proclamation R.269 of 2025, Gazette 53048' } } });
    expect(built.envelope.payload.rows[mm2]).toMatchObject({ data: { anchor: null, hold: 'LOCATION_UNRESOLVED' } });
    expect(built.audit.rows[mm2].codes).toContain('MATTER_REVIEW_HELD');
    matters[1].founder_verdict = 'approved';
    expect(() => buildM2AdmissionEvidence(input)).toThrow('M2_MATTER_PROPOSALS_INVALID');
  });
});
