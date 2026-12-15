import { describe, expect, it } from 'vitest';
import { distinctPeople, reviewedCandidates } from './fixtures/person-identities/m2-name-candidates';
import { proposeCabinetPersonId } from '@/lib/entities/m2-cabinet-identity';
import { CABINET_DIRECTORY_URL } from '@/lib/entities/connectors/cabinet';
import { PARLIAMENT_MEMBERS_URL } from '@/lib/entities/connectors/parliament';
import { M2_PUBLICATION_VERSION, type M2CabinetIdentityDecision, type M2CabinetLabelDecision, type M2CabinetRow, type M2CanonicalSnapshot, type M2Row, type M2ValidationEvidence } from '@/lib/entities/m2-publication-contract';
import { institutionHeadAuthorityKey, m2ClaimHash, validateM2Publication } from '@/lib/entities/m2-publication-validator';
import { publicationValueHash, proposeCanonicalId } from '@/lib/entities/publication-package';
import { prepareCabinetCloseout } from '../scripts/prepare-m2-cabinet-closeout';
import { prepareCabinetDecisions } from '../scripts/prepare-m2-cabinet-decisions';

const capturedAt = '2026-12-01T09:00:00Z';
const checkedAt = '2026-12-08T08:59:59Z';
const reviewedOn = '2026-12-02';
const officialUrl = 'https://commission.example.org/records';
const key = publicationValueHash('parliament-record');
const bodyKey = publicationValueHash('commission-register-record');
const personId = '0fc6861a-3124-4b17-b9b7-e9cdf5d33331';
const secondId = '36c4a2ae-2f59-447a-b5dd-5011509254cf';
const bodyId = proposeCanonicalId(bodyKey);
const term = { effectiveDate: null, departureDate: null };
const canonical: M2CanonicalSnapshot = {
  entities: [{ id: personId, name: 'First Example', type: 'person', aliases: ['F Example'], authorityKeys: [key] }],
  anchors: [], revisions: [],
};

function provenance(url = officialUrl, locator = 'record 1') {
  return { source: { url, locator, captureSha256: publicationValueHash(url), capturedAt, revoked: false },
    founderReview: null, dependencies: [] };
}
function roster(): Extract<M2Row, { kind: 'roster_link' }> {
  return { kind: 'roster_link', ...provenance(PARLIAMENT_MEMBERS_URL), data: {
    identity: { authorityKey: key, canonicalId: personId }, officialName: 'First Example', rosterName: 'First Example',
    matchTier: 'exact', house: 'National Assembly', party: 'Example Party',
  } };
}
function cabinet(): Extract<M2Row, { kind: 'cabinet_entry' }> {
  return { kind: 'cabinet_entry', ...provenance(CABINET_DIRECTORY_URL), data: {
    name: 'First Example', parliamentKey: key, matchType: 'exact', listedOffice: 'minister',
    office: 'minister', portfolio: 'Examples', hold: null, ...term,
  } };
}
function cabinetGap(name = 'Executive Example', locator = 'https://www.gov.za/about-government/contact-directory/example') {
  const row = cabinet();
  row.source.locator = locator;
  row.data = { ...row.data, name, parliamentKey: null, matchType: null };
  return row;
}
function office(): Extract<M2Row, { kind: 'office_fact' }> {
  return { kind: 'office_fact', ...provenance(), data: {
    identity: { authorityKey: key, canonicalId: personId }, personName: 'First Example', office: 'Minister',
    status: 'acting', ...term, verifiedOn: reviewedOn, reviewUntil: '2026-12-24',
  } };
}
function body(): Extract<M2Row, { kind: 'commission_body' }> {
  return { kind: 'commission_body', ...provenance(), data: {
    identity: { authorityKey: bodyKey, canonicalId: null }, name: 'Example Commission',
  } };
}
function matter(): Extract<M2Row, { kind: 'matter_candidate' }> {
  return { kind: 'matter_candidate', ...provenance(officialUrl + '/anchors'), data: {
    title: 'Reviewed matter', body: bodyId, canonicalId: null, reviewReference: 'MM1',
    anchor: { issuingAuthority: 'commission', jurisdiction: 'south africa', recordType: 'inquiry', reference: 'CASE 1999/1' },
  } };
}
function fixture(input: M2Row[], state: M2CanonicalSnapshot = canonical) {
  const evidence: M2ValidationEvidence = { canonical: state, captures: [], founderDecisions: [] };
  const rows: M2Row[] = input.map(row => {
    const claimSha256 = m2ClaimHash(row);
    const review = { decisionSha256: publicationValueHash([claimSha256, reviewedOn]), reviewedOn, claimSha256 };
    evidence.founderDecisions.push(review);
    const { url, captureSha256, capturedAt, revoked } = row.source;
    if (url && captureSha256 && capturedAt) {
      const receipt = evidence.captures.find(capture => capture.captureSha256 === captureSha256);
      if (receipt) receipt.claims.push(claimSha256);
      else {
        const officialKind = row.kind === 'matter_candidate' ? 'authoritative_matter_anchor' : 'official_record';
        const kind = row.kind === 'roster_link' || row.kind === 'cabinet_entry' ? 'directory' : officialKind;
        evidence.captures.push({ url, captureSha256, capturedAt, revoked, claims: [claimSha256], kind });
      }
    }
    return { ...row, founderReview: { decisionSha256: review.decisionSha256, reviewedOn } };
  });
  return { payload: { version: M2_PUBLICATION_VERSION, canonicalSnapshotSha256: publicationValueHash(state), rows }, evidence };
}
function run(input: ReturnType<typeof fixture>, asOf = checkedAt) {
  const packageSha256 = publicationValueHash(input.payload);
  return validateM2Publication({ packageSha256, payload: input.payload },
    { expectedPackageSha256: packageSha256, checkedAt: asOf, evidence: input.evidence });
}

describe('institution head admission', () => {
  const head: Extract<M2Row, { kind: 'institution_head' }> = { ...provenance('https://www.saps.gov.za/about/org_structure.php'),
    kind: 'institution_head', data: { identity: { canonicalId: personId, authorityKey: null }, personName: 'First Example',
      bodyKey: 'saps', headTitle: 'National Commissioner', status: 'substantive', ...term,
      verifiedOn: reviewedOn, reviewUntil: '2026-12-08' } };

  function newHead(name: string, distinctFrom?: { canonicalId: string; reason: string }[],
    authorityKey = institutionHeadAuthorityKey(head.data.bodyKey, name)) {
    const identity = { canonicalId: null, authorityKey };
    const row = { ...head, data: { ...head.data, identity, personName: name } };
    const f = fixture([row]);
    const claimSha256 = m2ClaimHash(row);
    const personIdentity = { kind: 'new_person' as const, reviewedBy: 'founder' as const, reviewedOn, identity,
      claimSha256, sourceClaimSha256: claimSha256, canonicalSnapshotSha256: publicationValueHash(canonical),
      ...(distinctFrom && { distinctFrom }) };
    const receipt = { claimSha256, reviewedOn, personIdentity };
    const decisionSha256 = publicationValueHash(receipt);
    f.evidence.founderDecisions[0] = { ...receipt, decisionSha256 };
    f.payload.rows[0].founderReview = { reviewedOn, decisionSha256 };
    return f;
  }

  it('requires the bound new-person decision and rejects a substituted authority key', () => {
    const f = newHead('New Person');
    expect(run(f).passed).toBe(1);
    delete f.evidence.founderDecisions[0].personIdentity;
    expect(run(f).byCode).toEqual({ FOUNDER_REVIEW_MISMATCH: 1 });
    expect(run(newHead('New Person', undefined, key)).byCode).toEqual({ FOUNDER_REVIEW_MISMATCH: 1 });
  });

  it.each(['First Example', 'F Example', 'Firsta Example'])('checks the candidate for %s against the signed distinction', name => {
    expect(run(newHead(name)).byCode).toEqual({ CANONICAL_NAME_CANDIDATE: 1 });
    const distinction = { canonicalId: personId, reason: 'Distinct careers documented in the biographies.' };
    expect(run(newHead(name, [{ ...distinction, canonicalId: secondId }])).refused).toBe(1);
    expect(run(newHead(name, [distinction, distinction])).refused).toBe(1);
    const reviewed = newHead(name, [distinction]);
    expect(run(reviewed).passed).toBe(1);
    distinction.reason = 'Changed after review';
    expect(run(reviewed).byCode).toEqual({ FOUNDER_REVIEW_MISMATCH: 1 });
  });

  it('requires a fresh capture, a matching body and a current founder decision', () => {
    expect(run(fixture([head])).passed).toBe(1);
    expect(run(fixture([head]), '2026-12-08T09:00:00Z').byCode).toEqual({ CAPTURE_EXPIRED: 1 });
    expect(run(fixture([{ ...head, ...provenance() }])).byCode).toEqual({ SOURCE_URL_MISMATCH: 1 });
    expect(run(fixture([{ ...head, data: { ...head.data, reviewUntil: '2026-12-07' } }])).byCode)
      .toEqual({ OFFICE_REVIEW_EXPIRED: 1 });
    const held = fixture([head]);
    held.evidence.founderDecisions = [];
    expect(run(held).refused).toBe(1);
  });

  it('rejects a second current occupant without an explicit correction', () => {
    const target = { recordKey: publicationValueHash([head.kind, head.data.bodyKey]), versionSha256: publicationValueHash('old') };
    const snapshot = { ...canonical, revisions: [target] };
    expect(run(fixture([head], snapshot)).byCode).toEqual({ HEAD_SUPERSESSION_REQUIRED: 1 });
    expect(run(fixture([head, { ...provenance(), kind: 'correction', data: {
      target, reason: 'New appointment', action: 'supersede', replacementClaimSha256: m2ClaimHash(head),
    } }], snapshot)).passed).toBe(2);
  });
});

describe('census name candidates', () => {
  function nameFixture(officialName: string, name: string) {
    const row = roster();
    row.data = { ...row.data, identity: { canonicalId: null, authorityKey: key }, officialName, rosterName: officialName };
    const state: M2CanonicalSnapshot = { ...canonical, entities: [{ id: personId, type: 'person', name, aliases: [], authorityKeys: [] }] };
    return { row, state, input: fixture([row], state) };
  }

  it.each(reviewedCandidates)('holds %s until its census candidate has a reuse decision', (officialName, name) => {
    const { row, state, input } = nameFixture(officialName, name);
    expect(run(input).byCode).toEqual({ CANONICAL_NAME_CANDIDATE: 1 });
    input.evidence.identityReuse = [{ authorityKey: key, entityId: personId, reviewedBy: 'founder', reviewedOn,
      claimSha256: m2ClaimHash(row), canonicalSnapshotSha256: publicationValueHash(state) }];
    expect(run(input)).toMatchObject({ passed: 1 });
  });

  it.each(distinctPeople)('can create %s when the census has a different person with the same surname', (officialName, name) => {
    expect(run(nameFixture(officialName, name).input)).toMatchObject({ passed: 1 });
  });
});

describe('Milestone 2 offline publication contract', () => {
  it('audits a real-format legacy payload even inside the office window and never borrows a source URL', () => {
    const payload = {
      version: 'm2-reviewed-package-v1',
      parliament: { source: { sourceUrl: PARLIAMENT_MEMBERS_URL, sourceSha256: key, retrievedAt: capturedAt,
        asOf: capturedAt, revoked: false }, linked: [], gaps: [] },
      cabinet: { source: { url: CABINET_DIRECTORY_URL, retrievedAt: capturedAt, sha256: key }, entries: [] },
      police: { kind: 'founder_verified', reviewedBy: 'founder', verifiedOn: reviewedOn, reviewDue: '2026-12-25',
        facts: [{ personName: 'First Example', personKey: null, office: 'Acting Minister', status: 'acting',
          ...term, supportingDocument: null }] },
      madlanga: { source: { url: 'https://criminaljusticecommission.org.za/media', reviewedFileSha256: key },
        body: [{ field: 'Official name', value: 'Example Commission', sourceReference: 'date stated' }],
        officeHolders: [], participants: [], matters: [], legalRepresentative: { sourceReference: 'date stated' },
        relationships: [], disclosedWitnesses: [] },
    };
    const hash = publicationValueHash(payload);
    const report = validateM2Publication({ payload, packageSha256: hash, status: 'offline_review_only' },
      { expectedPackageSha256: hash, checkedAt });
    expect(report).toMatchObject({ verdict: 'refused', legacy: true, passed: 0, refused: 3 });
    expect(report.rows.find(row => row.kind === 'office_fact')).toMatchObject({
      officeReviewCurrent: true, codes: expect.arrayContaining(['LEGACY_AUDIT_ONLY', 'SOURCE_URL_MISSING']),
    });
  });

  it.each(['exact', 'A', 'B'] as const)('admits a verified %s roster link and its Cabinet entry', matchTier => {
    const mp = roster();
    mp.data.matchTier = matchTier;
    const summary = run(fixture([mp, cabinet()]));
    expect(summary).toMatchObject({ verdict: 'pass', canonicalStateCompared: true, passed: 2, refused: 0 });
  });

  it('refuses a directory capture at the exact seven-day boundary, including its Cabinet dependent', () => {
    const exec = cabinet();
    exec.source.capturedAt = '2026-12-02T09:00:00Z';
    const summary = run(fixture([roster(), exec]), '2026-12-08T09:00:00Z');
    expect(summary.rows[0].codes).toEqual(['CAPTURE_EXPIRED']);
    expect(summary.rows[1].codes).toEqual(['ROSTER_LINK_REFUSED']);
  });

  it('retains tier C gaps and refuses a tier C link at schema validation', () => {
    const gap: M2Row = { kind: 'roster_gap', ...provenance(PARLIAMENT_MEMBERS_URL),
      data: { name: 'Other Example', party: 'Example Party', house: 'National Assembly', tier: 'C' } };
    expect(run(fixture([gap])).byCode).toEqual({ TIER_C_GAP: 1 });
    const input = fixture([roster()]);
    Object.assign(input.payload.rows[0].data, { matchTier: 'C' });
    expect(run(input).code).toBe('PACKAGE_SCHEMA_INVALID');
  });

  it('keeps a Cabinet label hold even with a valid roster identity', () => {
    const exec = cabinet();
    exec.data.hold = 'OFFICE_CONFLICT';
    exec.data.office = null;
    expect(run(fixture([roster(), exec])).byCode).toEqual({ CABINET_LABEL_HOLD: 1 });
  });

  it('requires an authoritative matter anchor, separated by authority', () => {
    const first = matter();
    const second = matter();
    second.data.anchor = { ...first.data.anchor!, issuingAuthority: 'other authority' };
    second.data.reviewReference = 'MM2';
    expect(run(fixture([body(), first, second])).passed).toBe(3);
    second.data.anchor = null;
    expect(run(fixture([body(), first, second])).byCode).toEqual({ MATTER_ANCHOR_MISSING: 1 });
  });

  it('refuses same-anchor collisions and a purported anchor from an ordinary capture', () => {
    const second = matter();
    second.data.anchor!.reference = '  case-1999.1 ';
    second.data.reviewReference = 'MM2';
    expect(run(fixture([body(), matter(), second])).byCode).toEqual({ DUPLICATE_RECORD: 2 });
    const input = fixture([body(), matter()]);
    input.evidence.captures[1].kind = 'official_record';
    expect(run(input).byCode).toEqual({ CAPTURE_CLAIM_MISMATCH: 1 });
  });

  it.each([
    ['2026-12-01T21:59:59Z', 'OFFICE_REVIEW_NOT_STARTED'],
    ['2026-12-01T22:00:00Z', null],
    ['2026-12-24T21:59:59Z', null],
    ['2026-12-24T22:00:00Z', 'OFFICE_REVIEW_EXPIRED'],
  ])('evaluates the inclusive office review window in SAST at %s', (asOf, refusal) => {
    const check = run(fixture([office()]), asOf).rows[0];
    expect(check.officeReviewCurrent).toBe(refusal === null);
    if (refusal) expect(check.codes).toContain(refusal);
    else expect(check.codes).toEqual([]);
  });

  it('preserves suspended and acting facts and rejects ended without a departure date', () => {
    const fact = office();
    fact.data.status = 'suspended';
    expect(run(fixture([fact])).passed).toBe(1);
    fact.data.status = 'ended';
    expect(run(fixture([fact])).byCode).toEqual({ TERM_DATES_INVALID: 1 });
  });

  it('refuses reassignment, missing canonical evidence and alias-only creation', () => {
    const row = roster();
    row.data.identity.canonicalId = secondId;
    const state = structuredClone(canonical);
    state.entities.push({ id: secondId, name: row.data.rosterName, type: 'person', aliases: [], authorityKeys: [] });
    expect(run(fixture([row], state)).byCode).toEqual({ CANONICAL_CONFLICT: 1 });

    const unbound = roster();
    unbound.data.identity = { authorityKey: publicationValueHash('unbound'), canonicalId: null };
    unbound.data.officialName = unbound.data.rosterName = 'F Example';
    expect(run(fixture([unbound])).byCode).toEqual({ CANONICAL_NAME_CANDIDATE: 1 });

    const input = fixture([roster()]);
    input.evidence.canonical = null;
    expect(run(input).byCode).toEqual({ CANONICAL_SNAPSHOT_MISSING: 1 });
    input.evidence.canonical = state;
    expect(run(input).code).toBe('CANONICAL_SNAPSHOT_HASH_MISMATCH');
  });

  it('admits a reviewed Commission role only with a passing body row', () => {
    const holder: M2Row = { kind: 'commission_office_holder', ...provenance(),
      data: { name: 'First Example', identity: { canonicalId: personId, authorityKey: key }, body: bodyId, role: 'Chair', ...term } };
    const participant: M2Row = { kind: 'commission_participant', ...provenance(),
      data: { name: 'First Example', identity: { canonicalId: personId, authorityKey: key }, body: bodyId, roleAsStated: 'Witness' } };
    expect(run(fixture([body(), holder, participant])).passed).toBe(3);
    expect(run(fixture([holder, participant])).byCode).toEqual({ COMMISSION_BODY_UNRESOLVED: 2 });
  });

  it('checks the independent capture and founder decisions after package rehashing', () => {
    const input = fixture([roster()]);
    const row = input.payload.rows[0] as Extract<M2Row, { kind: 'roster_link' }>;
    row.data.party = 'A different party';
    expect(run(input).byCode).toEqual({ CAPTURE_CLAIM_MISMATCH: 1, FOUNDER_REVIEW_MISMATCH: 1 });
  });

  it('refuses a revoked capture and a missing review binding', () => {
    const input = fixture([roster()]);
    input.evidence.captures[0].revoked = true;
    Object.assign(input.payload.rows[0], { founderReview: null });
    expect(run(input).byCode).toEqual({ CAPTURE_REVOKED: 1, FOUNDER_REVIEW_MISSING: 1 });
  });

  it('refuses changed bytes against a package hash and an unpinned rehash', () => {
    const input = fixture([roster()]);
    const hash = publicationValueHash(input.payload);
    input.payload.rows.pop();
    const options = { expectedPackageSha256: hash, checkedAt, evidence: input.evidence };
    expect(validateM2Publication({ packageSha256: hash, payload: input.payload }, options).code).toBe('PACKAGE_HASH_MISMATCH');
    expect(validateM2Publication({ packageSha256: publicationValueHash(input.payload), payload: input.payload }, options).code)
      .toBe('PACKAGE_HASH_MISMATCH');
  });

  it('requires exact dependency and correction target versions', () => {
    const target = { recordKey: publicationValueHash('record'), versionSha256: publicationValueHash('old') };
    const correction: M2Row = { kind: 'correction', ...provenance(), dependencies: [target],
      data: { action: 'retract', target, reason: 'Correction checked against official record' } };
    expect(run(fixture([correction], { ...canonical, revisions: [target] })).passed).toBe(1);
    expect(run(fixture([correction])).byCode).toEqual({ CORRECTION_TARGET_CHANGED: 1, DEPENDENCY_MISMATCH: 1 });
  });

  it('refuses supersession with an unrelated replacement even if both rows are reviewed', () => {
    const target = { recordKey: publicationValueHash('record'), versionSha256: publicationValueHash('old') };
    const replacement = office();
    const correction: M2Row = { kind: 'correction', ...provenance(),
      data: { action: 'supersede', target, reason: 'Updated office', replacementClaimSha256: m2ClaimHash(replacement) } };
    expect(run(fixture([correction, replacement], { ...canonical, revisions: [target] })).byCode)
      .toEqual({ CORRECTION_REPLACEMENT_REFUSED: 1 });
  });
});

describe('founder-bound legacy roster reuse', () => {
  function mckenzies() {
    const row = roster();
    row.data.officialName = 'Gayton McKenzie';
    row.data.rosterName = 'Gayton McKenzie';
    const state: M2CanonicalSnapshot = { entities: [
      { id: personId, name: 'Gayton McKenzie', type: 'person', aliases: [], authorityKeys: [] },
      { id: secondId, name: 'Aiden McKenzie', type: 'person', aliases: [], authorityKeys: [] },
    ], anchors: [], revisions: [] };
    return { row, state };
  }

  it('refuses an unbound canonical ID based on a matching name alone', () => {
    const { row, state } = mckenzies();
    expect(run(fixture([row], state)).byCode).toEqual({ CANONICAL_REUSE_REVIEW_REQUIRED: 1 });
  });

  it('reuses Gayton only with the exact founder authorization and keeps Aiden separate', () => {
    const { row, state } = mckenzies();
    row.data.identity.canonicalId = null;
    const input = fixture([row], state);
    const decision = { authorityKey: key, entityId: personId, reviewedBy: 'founder' as const, reviewedOn,
      claimSha256: m2ClaimHash(row), canonicalSnapshotSha256: publicationValueHash(state) };
    input.evidence.identityReuse = [decision];
    expect(run(input)).toMatchObject({ passed: 1, refused: 0 });
    input.evidence.identityReuse = [{ ...decision, entityId: secondId }];
    expect(run(input).byCode).toEqual({ CANONICAL_REUSE_MISMATCH: 1 });
  });

  it('holds an alternate roster-name hit to avoid creating a second canonical identity', () => {
    const { row, state } = mckenzies();
    row.data.identity.canonicalId = null;
    row.data.officialName = 'Gayton Extended McKenzie';
    row.data.matchTier = 'A';
    expect(run(fixture([row], state)).byCode).toEqual({ CANONICAL_NAME_CANDIDATE: 1 });
  });
});

describe('remaining Milestone 2 contract checks', () => {
  it('cannot admit both a directory departure and a current roster link for the same authority', () => {
    const existing = roster();
    const previous = { captureSha256: publicationValueHash('previous directory'), capturedAt: '2026-11-25T00:00:00Z' };
    const departure: M2Row = { kind: 'roster_departure', ...provenance(PARLIAMENT_MEMBERS_URL), data: {
      authorityKey: key, officialName: 'First Example', house: 'National Assembly', party: 'Example Party',
      status: 'left_directory', lastPresent: previous,
    } };
    const input = fixture([existing, departure]);
    input.evidence.captures.push({ url: PARLIAMENT_MEMBERS_URL, ...previous, kind: 'directory', revoked: false,
      claims: [m2ClaimHash(departure)] });
    expect(run(input).byCode).toEqual({ DIRECTORY_STATUS_CONFLICT: 2 });
    input.evidence.captures.pop();
    expect(run(input).byCode).toMatchObject({ DIRECTORY_PRESENCE_PROOF_MISSING: 1 });
  });

  it('refuses a held matter even if an anchor and decision are supplied', () => {
    const held = matter();
    held.data.reviewReference = 'MM2';
    held.data.hold = 'LOCATION_UNRESOLVED';
    const result = run(fixture([body(), held]));
    expect(result.byCode).toEqual({ MATTER_REVIEW_HELD: 1 });
  });
});

it('reuses a verified roster identity for the Police fact while retaining the separate capture refusal', () => {
  const state: M2CanonicalSnapshot = { ...canonical, entities: [] };
  const person = roster();
  person.data.identity.canonicalId = null;
  const fact = office();
  fact.data.identity.canonicalId = null;
  fact.source.capturedAt = null;
  const checked = run(fixture([person, fact], state));
  expect(checked.rows[1]).toMatchObject({ codes: ['CAPTURE_MISSING'],
    rosterIdentity: { authorityKey: key, canonicalId: proposeCanonicalId(key), rosterClaimSha256: m2ClaimHash(person) } });
  const incomplete = fixture([person, fact], state);
  incomplete.evidence.founderDecisions.shift();
  expect(run(incomplete).rows[1].codes).toContain('CANONICAL_IDENTITY_MISSING');
});

describe('founder-confirmed Cabinet identities', () => {
  const profile = 'https://www.gov.za/about-government/contact-directory/example';
  const snapshot = (type: 'person' | 'institution' = 'person'): M2CanonicalSnapshot => ({
    ...canonical, entities: [...canonical.entities, { id: secondId, name: 'Executive Example', type, aliases: [], authorityKeys: [] }],
  });

  function bind(input: ReturnType<typeof fixture>, index: number, changes: Partial<M2CabinetIdentityDecision> = {}) {
    const row = input.payload.rows[index] as M2CabinetRow;
    const base = { profile: row.source.locator!, claimSha256: m2ClaimHash(row), reviewedBy: 'founder' as const, reviewedOn };
    const decision: M2CabinetIdentityDecision = changes.kind === 'member'
      ? { ...base, ...changes, kind: 'member', authorityKey: key }
      : { ...base, canonicalSnapshotSha256: input.payload.canonicalSnapshotSha256, ...changes, kind: 'non_member', entityId: secondId };
    row.data.matchType = 'founder';
    if (decision.kind === 'member') row.data.parliamentKey = decision.authorityKey;
    else row.data.canonicalId = decision.entityId;
    const decisionSha256 = publicationValueHash(decision);
    row.founderReview = { reviewedOn, decisionSha256 };
    input.evidence.founderDecisions[index] = { ...row.founderReview, claimSha256: m2ClaimHash(row), cabinetIdentity: decision };
  }

  it('admits an explicit name variant only through a passing roster authority', () => {
    const input = fixture([roster(), cabinetGap('Alternate Name')], snapshot());
    bind(input, 1, { kind: 'member' });
    expect(run(input).rows[1]).toMatchObject({ verdict: 'pass', cabinetIdentity: { authorityKey: key, canonicalId: personId } });
    input.payload.rows[0].founderReview = null;
    expect(run(input).rows[1].codes).toContain('ROSTER_LINK_REFUSED');
    input.payload.rows.shift();
    expect(run(input).rows[0].codes).toContain('CABINET_IDENTITY_MISMATCH');
  });

  it('admits an existing non-member person and keeps the Police fact independent', () => {
    const exec = cabinetGap();
    exec.data.portfolio = 'Police';
    const police = office();
    police.data.personName = exec.data.name;
    police.data.identity = { authorityKey: null, canonicalId: secondId };
    police.source.capturedAt = null;
    const input = fixture([exec, police], snapshot());
    const originalOffice = run(input).rows[1];
    bind(input, 0);
    const audit = run(input);
    expect(audit.rows[0]).toMatchObject({ verdict: 'pass', cabinetIdentity: { authorityKey: null, canonicalId: secondId } });
    expect(audit.rows[1]).toEqual(originalOffice);
    expect(audit.rows[1].codes).toEqual(['CAPTURE_MISSING']);
    expect(input.payload.rows[0].data).not.toHaveProperty('status');
  });

  it('refuses a Cabinet identity receipt presented as an office-fact review', () => {
    const police = office();
    const input = fixture([cabinetGap(), police], snapshot());
    bind(input, 0);
    input.evidence.founderDecisions[1].cabinetIdentity = input.evidence.founderDecisions[0].cabinetIdentity;
    expect(run(input).rows[1].codes).toEqual(['FOUNDER_REVIEW_MISMATCH']);
  });

  it('refuses a name-only match and a canonical ID without a founder identity receipt', () => {
    expect(run(fixture([roster(), cabinetGap('First Example')], snapshot())).rows[1].codes).toContain('CABINET_IDENTITY_GAP');
    const row = cabinetGap();
    row.data.canonicalId = secondId;
    row.data.matchType = 'founder';
    expect(run(fixture([row], snapshot())).rows[0].codes).toContain('CABINET_IDENTITY_MISMATCH');
  });

  it.each([
    ['profile', profile + '/different'],
    ['claimSha256', publicationValueHash('different captured claim')],
    ['canonicalSnapshotSha256', publicationValueHash('different snapshot')],
  ] as const)('refuses a mismatch in the signed %s', (field, value) => {
    const input = fixture([cabinetGap()], snapshot());
    bind(input, 0, { [field]: value });
    expect(run(input).rows[0].codes).toContain('CABINET_IDENTITY_MISMATCH');
  });

  it('refuses an amended official portfolio even if the target stays the same', () => {
    const input = fixture([cabinetGap()], snapshot());
    bind(input, 0);
    (input.payload.rows[0] as M2CabinetRow).data.portfolio = 'Changed Office';
    expect(run(input).rows[0].codes).toEqual([
      'CABINET_IDENTITY_MISMATCH', 'CAPTURE_CLAIM_MISMATCH', 'FOUNDER_REVIEW_MISMATCH',
    ]);
  });

  it('refuses a missing entity and an entity of the wrong type', () => {
    const missing = fixture([cabinetGap()], canonical);
    bind(missing, 0);
    expect(run(missing).rows[0].codes).toEqual(['CANONICAL_IDENTITY_MISSING']);
    const wrongType = fixture([cabinetGap()], snapshot('institution'));
    bind(wrongType, 0);
    expect(run(wrongType).rows[0].codes).toEqual(['CANONICAL_CONFLICT']);
  });

  it.each(['member', 'non_member'] as const)('refuses a %s target bound to two profiles', kind => {
    const input = fixture([roster(), cabinetGap(), cabinetGap('Another Profile', profile + '-2')], snapshot());
    bind(input, 1, { kind });
    bind(input, 2, { kind });
    expect(run(input).byCode).toMatchObject({ CABINET_IDENTITY_DUPLICATE: 2 });
  });

  it('keeps the label hold despite a signed confirmation', () => {
    const held = cabinetGap();
    held.data.hold = 'OFFICE_CONFLICT';
    held.data.office = null;
    const input = fixture([held], snapshot());
    bind(input, 0);
    expect(run(input).rows[0].codes).toEqual(['CABINET_LABEL_HOLD']);
  });

  it('converts the reviewed profiles and preserves the original founder file', () => {
    const row = cabinetGap('Alternate Name');
    const input = fixture([roster(), row], snapshot());
    const digest = publicationValueHash('remaining blocks');
    const founder = { version: 'm2-founder-decisions-v1', decisions: [], crosswalks: [] };
    const conversion = {
      founderDecisions: founder,
      confirmations: { version: 'm2-cabinet-identity-confirmations-v1', sourceRemainingBlocksSha256: digest,
        confirmations: [{ directoryName: row.data.name, profile, entityId: secondId, authorityKey: key,
          rosterName: 'First Example', reviewedBy: 'founder', reviewedOn }] },
      remainingBlocksSha256: digest,
      package: { payload: input.payload, packageSha256: publicationValueHash(input.payload) },
      evidence: input.evidence, checkedAt,
    };
    expect(prepareCabinetDecisions(conversion)).toEqual({ ...founder, cabinetIdentity: [
      { kind: 'member', profile, authorityKey: key, claimSha256: m2ClaimHash(row), reviewedBy: 'founder', reviewedOn },
    ] });
    expect(() => prepareCabinetDecisions({ ...conversion, remainingBlocksSha256: publicationValueHash('different') }))
      .toThrow('M2_CABINET_CONFIRMATION_SOURCE_MISMATCH');
    conversion.evidence.founderDecisions.shift();
    expect(() => prepareCabinetDecisions(conversion)).toThrow('M2_CABINET_ROSTER_CONFIRMATION_MISMATCH');
  });
});

describe('Cabinet close-out decisions', () => {
  const profile = 'https://www.gov.za/about-government/contact-directory/closeout-example';
  type NewPerson = Extract<M2CabinetIdentityDecision, { kind: 'new_person' }>;

  const newCandidate = (name = 'Other Incumbent', locator = profile) => cabinetGap(name, locator);

  function heldLabel() {
    const row = cabinet();
    row.source.locator = profile;
    row.data = { ...row.data, office: null, portfolio: null, hold: 'OFFICE_CONFLICT' };
    return row;
  }

  function bindReceipt(input: ReturnType<typeof fixture>, index: number, receipt:
    { cabinetIdentity: NewPerson } | { cabinetLabel: M2CabinetLabelDecision }) {
    const row = input.payload.rows[index];
    const decision = 'cabinetIdentity' in receipt ? receipt.cabinetIdentity : receipt.cabinetLabel;
    row.founderReview = { reviewedOn, decisionSha256: publicationValueHash(decision) };
    input.evidence.founderDecisions[index] = { ...row.founderReview, claimSha256: m2ClaimHash(row), ...receipt };
  }

  function bindNew(input: ReturnType<typeof fixture>, index = 0, changes: Partial<NewPerson> = {}) {
    const row = input.payload.rows[index] as M2CabinetRow;
    const decision: NewPerson = {
      kind: 'new_person', profile: row.source.locator!, claimSha256: m2ClaimHash(row),
      proposedId: proposeCabinetPersonId(row.source.locator), canonicalSnapshotSha256: input.payload.canonicalSnapshotSha256,
      reviewedBy: 'founder', reviewedOn, ...changes,
    };
    row.data = { ...row.data, matchType: 'founder', parliamentKey: null, canonicalId: decision.proposedId };
    bindReceipt(input, index, { cabinetIdentity: decision });
  }

  function bindLabel(input: ReturnType<typeof fixture>, index: number, changes: Partial<M2CabinetLabelDecision> = {}) {
    const row = input.payload.rows[index] as M2CabinetRow;
    const decision: M2CabinetLabelDecision = { profile: row.source.locator!, claimSha256: m2ClaimHash(row),
      office: 'deputy_minister', portfolio: 'Examples', reviewedBy: 'founder', reviewedOn, ...changes };
    row.data = { ...row.data, founderLabel: { office: decision.office, portfolio: decision.portfolio } };
    bindReceipt(input, index, { cabinetLabel: decision });
  }

  it('admits a deterministic new person for publication without a roster link or office fact', () => {
    const input = fixture([newCandidate()]);
    bindNew(input);
    const canonicalId = proposeCabinetPersonId(profile);
    const audit = run(input);
    expect(audit.rows[0]).toMatchObject({ verdict: 'pass', cabinetIdentity: { authorityKey: null, canonicalId, createPerson: true } });
    expect(input.payload.rows[0].data).toMatchObject({ parliamentKey: null, canonicalId, matchType: 'founder' });
    expect(input.payload.rows[0].data).not.toHaveProperty('status');
  });

  it('refuses a deterministic ID already occupied in the canonical census', () => {
    const collision: M2CanonicalSnapshot = { ...canonical, entities: [...canonical.entities,
      { id: proposeCabinetPersonId(profile), name: 'Unrelated Institution', type: 'institution', aliases: [], authorityKeys: [] }] };
    const input = fixture([newCandidate()], collision);
    bindNew(input);
    expect(run(input).rows[0].codes).toEqual(['CANONICAL_CONFLICT']);
  });

  it('refuses a free-form proposed ID and a decision for another census', () => {
    const wrongId = fixture([newCandidate()]);
    bindNew(wrongId, 0, { proposedId: secondId });
    expect(run(wrongId).rows[0].codes).toEqual(['CABINET_NEW_PERSON_ID_MISMATCH']);
    const wrongCensus = fixture([newCandidate()]);
    bindNew(wrongCensus, 0, { canonicalSnapshotSha256: publicationValueHash('different census') });
    expect(run(wrongCensus).rows[0].codes).toContain('CABINET_IDENTITY_MISMATCH');
  });

  it('refuses an existing roster key matched by name without a census match', () => {
    const member = roster();
    member.data.identity.canonicalId = null;
    const input = fixture([member, newCandidate(member.data.rosterName)], { ...canonical, entities: [] });
    bindNew(input, 1);
    expect(run(input).rows[0].verdict).toBe('pass');
    expect(run(input).rows[1].codes).toEqual(['CABINET_NEW_PERSON_CANDIDATE']);
  });

  it('refuses a possible variant of an existing canonical alias', () => {
    const state: M2CanonicalSnapshot = { ...canonical, entities: [{
      id: secondId, name: 'Canonical Example', type: 'person', aliases: ['Calvin Thabo Incumbent'], authorityKeys: [],
    }] };
    const input = fixture([newCandidate('Calvin Incumbent')], state);
    bindNew(input);
    expect(run(input).rows[0].codes).toEqual(['CANONICAL_NAME_CANDIDATE']);
  });

  it.each([true, false])('refuses a duplicated deterministic ID (same profile = %s)', sameProfile => {
    const input = fixture([newCandidate(), newCandidate('Separate Incumbent', sameProfile ? profile : profile + '-2')]);
    bindNew(input);
    bindNew(input, 1, { proposedId: proposeCabinetPersonId(profile) });
    expect(run(input).byCode).toMatchObject({ CABINET_IDENTITY_DUPLICATE: 2 });
  });

  it('clears a held label with a bound decision and preserves the capture fields', () => {
    const input = fixture([roster(), heldLabel()]);
    bindLabel(input, 1);
    expect(run(input).rows[1]).toMatchObject({ verdict: 'pass', cabinetIdentity: { authorityKey: key, canonicalId: personId } });
    expect(input.payload.rows[1].data).toMatchObject({ listedOffice: 'minister', office: null, portfolio: null,
      hold: 'OFFICE_CONFLICT', founderLabel: { office: 'deputy_minister', portfolio: 'Examples' } });
  });

  it.each([{ claimSha256: publicationValueHash('another held row') }, { portfolio: null }])(
    'refuses a changed claim or missing portfolio in the label decision',
    changes => {
      const input = fixture([roster(), heldLabel()]);
      bindLabel(input, 1, changes);
      expect(run(input).rows[1].codes).toEqual(['CABINET_LABEL_HOLD', 'CABINET_LABEL_MISMATCH']);
    },
  );

  it('refuses an unbound label overlay and preserves the captured hold', () => {
    const held = heldLabel();
    expect(run(fixture([roster(), held])).rows[1].codes).toEqual(['CABINET_LABEL_HOLD']);
    held.data.founderLabel = { office: 'deputy_minister', portfolio: 'Examples' };
    expect(run(fixture([roster(), held])).rows[1].codes).toContain('CABINET_LABEL_HOLD');
  });

  it('keeps the identity gap even with a valid label correction', () => {
    const held = heldLabel();
    held.data.parliamentKey = null;
    held.data.matchType = null;
    const input = fixture([held]);
    bindLabel(input, 0);
    expect(run(input).rows[0].codes).toEqual(['CABINET_IDENTITY_GAP']);
  });

  it('keeps suspended and acting Police facts separate from the Cabinet label', () => {
    const suspended = office();
    suspended.data.office = 'Minister of Police';
    suspended.data.status = 'suspended';
    const acting = office();
    acting.data = { ...acting.data, office: 'Minister of Police', personName: 'Acting Example',
      identity: { authorityKey: null, canonicalId: secondId } };
    const input = fixture([roster(), heldLabel(), suspended, acting], { ...canonical, entities: [...canonical.entities,
      { id: secondId, name: acting.data.personName, type: 'person', aliases: [], authorityKeys: [] }] });
    const before = run(input).rows.slice(2);
    const facts = structuredClone(input.payload.rows.slice(2));
    bindLabel(input, 1, { office: 'minister', portfolio: 'Police' });
    expect(run(input).rows[1].verdict).toBe('pass');
    expect(run(input).rows.slice(2)).toEqual(before);
    expect(input.payload.rows.slice(2)).toEqual(facts);
    expect(input.payload.rows[1].data).not.toHaveProperty('status');
  });

  it('converts the pinned close-out and refuses a different remaining-blocks hash', () => {
    const row = newCandidate();
    const proposedId = proposeCabinetPersonId(profile);
    const input = fixture([row]);
    const digest = publicationValueHash('remaining review report');
    const founder = { version: 'm2-founder-decisions-v1', decisions: [], crosswalks: [] };
    const conversion = {
      founderDecisions: founder,
      closeout: { version: 'm2-founder-closeout-v1', sourceRemainingBlocksSha256: digest, labelCorrections: [],
        newPeople: [{ directoryName: row.data.name, profile, reviewedBy: 'founder', reviewedOn, proposedId }] },
      remainingBlocks: { cabinetGaps: [{ name: row.data.name, profile, proposedId, codes: [] }], cabinetLabelHolds: [] },
      remainingBlocksSha256: digest, package: { payload: input.payload, packageSha256: publicationValueHash(input.payload) },
      evidence: input.evidence, checkedAt,
    };
    expect(prepareCabinetCloseout(conversion)).toMatchObject({ cabinetIdentity: [{
      kind: 'new_person', profile, proposedId, canonicalSnapshotSha256: input.payload.canonicalSnapshotSha256,
    }] });
    expect(() => prepareCabinetCloseout({ ...conversion, remainingBlocksSha256: publicationValueHash('another report') }))
      .toThrow('M2_CABINET_CLOSEOUT_SOURCE_MISMATCH');
  });
});
