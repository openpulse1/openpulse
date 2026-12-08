import { z } from 'zod';
import { cabinetLabelComplete, cabinetLabelHeld, matchesCabinetDecision } from './m2-cabinet-identity';
import { CABINET_DIRECTORY_URL } from './connectors/cabinet';
import { PARLIAMENT_MEMBERS_URL, PARLIAMENT_POLICY, parseParliamentDirectory } from './connectors/parliament';
import { reconcileParliamentRoster } from './connectors/parliament-roster';
import { expandM2Batches, m2BatchDecision, m2CarryForwardReport, m2ExactBatch, type M2BatchLists } from './m2-carry-forward';
import { m2RosterAuthorityKey, refreshM2Directories, type FreshM2Directories } from './m2-directory-refresh';
import { identityPlan, type M2ReuseDecision } from './m2-identity-plan';
import {
  m2CabinetIdentityDecision, m2CabinetLabelDecision, m2CanonicalSnapshot, m2Digest, m2IdentityReuseDecision, m2PayloadSchema, m2StrictEnvelopeSchema, m2Timestamp, m2ValidationEvidence,
  type M2CabinetIdentityDecision, type M2CabinetLabelDecision, type M2CabinetRow, type M2CanonicalSnapshot, type M2Row, type M2ValidationEvidence,
} from './m2-publication-contract';
import { m2ClaimHash, validateM2Publication } from './m2-publication-validator';
import { adaptM2Rehearsal } from './m2-rehearsal-adapter';
import { cabinetGapPlans, cabinetLabelReviews, commissionRows, planDepartures, type M2CommissionInput } from './m2-remaining-blocks';
import { buildReviewedM2 } from './m2-reviewed-package';
import { publicationValueHash } from './publication-package';

const day = z.iso.date();
const approved = { reviewedBy: z.literal('founder'), reviewedOn: day };
export const founderDecisionFile = z.strictObject({
  version: z.literal('m2-founder-decisions-v1'),
  decisions: z.array(z.strictObject({ ...approved, claimSha256: m2Digest })).max(2000),
  crosswalks: z.array(z.strictObject({
    ...approved, kind: z.enum(['parliament_exact', 'cabinet']), fileSha256: m2Digest,
  })).max(2),
  batches: z.array(m2BatchDecision).max(4).optional(),
  identityReuse: z.array(m2IdentityReuseDecision).max(1000).optional(),
  cabinetIdentity: z.array(m2CabinetIdentityDecision).max(200).optional(),
  cabinetLabel: z.array(m2CabinetLabelDecision).max(200).optional(),
});
export const m2DirectoryArchives = z.strictObject({
  version: z.literal('m2-directory-archives-v1'),
  parliament: z.strictObject({ url: z.literal(PARLIAMENT_MEMBERS_URL), sha256: m2Digest, retrievedAt: m2Timestamp }),
  cabinet: z.strictObject({ url: z.literal(CABINET_DIRECTORY_URL), sha256: m2Digest, retrievedAt: m2Timestamp }),
});

type Inputs = Parameters<typeof buildReviewedM2>[0];
type Rehearsal = ReturnType<typeof buildReviewedM2>['payload'];
type FounderFile = z.infer<typeof founderDecisionFile>;
type Decision = M2ValidationEvidence['founderDecisions'][number];
type Capture = M2ValidationEvidence['captures'][number];
export type AdmissionInput = {
  rehearsal: { payload: Rehearsal; packageSha256: string };
  historical: Inputs;
  frozenCrosswalks: Record<'parliament' | 'cabinet', { rowHash: string; fileSha256: string }>;
  snapshot: unknown;
  decisionFile: unknown;
  fresh?: FreshM2Directories;
  prior?: { package: unknown; evidence: unknown };
  remaining?: { commission?: M2CommissionInput };
  checkedAt: string;
};

function refuse(code: string): never {
  throw new Error(code);
}

function assertEqual(left: unknown, right: unknown, code: string) {
  if (publicationValueHash(left) !== publicationValueHash(right)) refuse(code);
}

const directoryAge = PARLIAMENT_POLICY.maxAgeDays * 86_400_000;
function currentCapture(capturedAt: string, checkedAt: string) {
  const age = Date.parse(checkedAt) - Date.parse(capturedAt);
  return age >= 0 && age < directoryAge;
}

function checkHistorical(input: AdmissionInput) {
  const { payload, packageSha256 } = input.rehearsal;
  if (publicationValueHash(payload) !== packageSha256) refuse('M2_REHEARSAL_HASH_MISMATCH');
  const old = buildReviewedM2(input.historical);
  const { parliament, cabinet, madlanga, police } = old.payload;
  for (const field of ['parliament', 'cabinet'] as const) {
    if (old.replay[field] !== input.frozenCrosswalks[field].rowHash) refuse('M2_FROZEN_CROSSWALK_MISMATCH');
  }
  assertEqual({ parliament, cabinet, madlanga }, {
    parliament: payload.parliament, cabinet: payload.cabinet, madlanga: payload.madlanga,
  }, 'M2_HISTORICAL_CLAIM_MISMATCH');
  assertEqual(police.facts, payload.police.facts, 'M2_POLICE_CLAIM_CHANGED');
  return old.payload;
}

function datedTierReviews(input: Inputs) {
  const replay = reconcileParliamentRoster(input.roster, parseParliamentDirectory(input.directory), input.tiers);
  return new Map(replay.matched.flatMap(row => row.matchType === 'reviewed'
    ? [[m2RosterAuthorityKey(row.directory.authorityId), row.review] as const] : []));
}

function addCapture(captures: Map<string, Capture>, source: Omit<Capture, 'claims'>, claimSha256: string) {
  const key = publicationValueHash([source.url, source.captureSha256, source.capturedAt]);
  const proof = captures.get(key) ?? { ...source, claims: [] };
  if (proof.kind !== source.kind) refuse('M2_CAPTURE_KIND_CONFLICT');
  proof.claims.push(claimSha256);
  captures.set(key, proof);
}

function collectProof(row: M2Row, claimSha256: string, checkedAt: string, captures: Map<string, Capture>) {
  const { url, captureSha256, capturedAt, revoked } = row.source;
  if (!url || !captureSha256 || !capturedAt || revoked) return;
  switch (row.kind) {
    case 'roster_link':
    case 'cabinet_entry':
    case 'roster_departure':
      if (!currentCapture(capturedAt, checkedAt)) return;
      addCapture(captures, { url, captureSha256, capturedAt, revoked, kind: 'directory' }, claimSha256);
      if (row.kind === 'roster_departure') {
        addCapture(captures, { url, ...row.data.lastPresent, revoked: false, kind: 'directory' }, claimSha256);
      }
      break;
    case 'commission_body':
      for (const { reference, ...proof } of row.data.proclamationChain?.captured ?? []) {
        const kind = reference === 'R269/2025' ? 'authoritative_matter_anchor' : 'official_record';
        addCapture(captures, { ...proof, revoked: false, kind }, claimSha256);
      }
      break;
    case 'matter_candidate':
      if (row.data.reviewReference === 'MM1' && row.data.anchor) {
        addCapture(captures, { url, captureSha256, capturedAt, revoked, kind: 'authoritative_matter_anchor' }, claimSha256);
      }
      break;
  }
}

function hasReviewableClaim(row: M2Row) {
  return row.kind !== 'roster_gap' && row.kind !== 'review_only'
    && (row.kind !== 'cabinet_entry' || (row.data.parliamentKey !== null && row.data.hold === null));
}

function releaseRows(data: Rehearsal) {
  const adapted = adaptM2Rehearsal(data);
  if (!adapted) refuse('M2_REHEARSAL_SHAPE_INVALID');
  return adapted.rows;
}

function historicDecision(row: M2Row, tierReviews: ReturnType<typeof datedTierReviews>,
  approvals: Map<string, { reviewedOn: string }>) {
  if (row.kind === 'office_fact') return row.data.reverifiedOn ?? row.data.verifiedOn;
  if (row.kind === 'roster_link') {
    if (row.data.matchTier === 'exact') return approvals.get('parliament_exact')?.reviewedOn;
    const review = tierReviews.get(row.data.identity.authorityKey ?? '');
    if (!review || review.tier !== row.data.matchTier || review.official_name !== row.data.officialName
      || review.roster_name !== row.data.rosterName || review.house !== row.data.house) return undefined;
    return review.reviewed_at;
  }
  if (row.kind === 'cabinet_entry' && hasReviewableClaim(row)) return approvals.get('cabinet')?.reviewedOn;
  return undefined;
}

function checkedRefresh(input: AdmissionInput, baseline: M2Row[]) {
  if (!input.fresh) return null;
  if (!currentCapture(input.fresh.parliamentRetrievedAt, input.checkedAt)
    || !currentCapture(input.fresh.cabinetRetrievedAt, input.checkedAt)) refuse('M2_REFRESH_CAPTURE_STALE_OR_FUTURE');
  return refreshM2Directories(input.historical, input.fresh, baseline);
}

function approvedCrosswalks(input: AdmissionInput, file: FounderFile) {
  const approvals = new Map(file.crosswalks.map(item => [item.kind, item]));
  if (approvals.size !== file.crosswalks.length) refuse('M2_DUPLICATE_DECISION');
  for (const item of approvals.values()) {
    const expected = item.kind === 'cabinet' ? input.frozenCrosswalks.cabinet.fileSha256 : input.frozenCrosswalks.parliament.fileSha256;
    if (expected !== item.fileSha256) refuse('M2_CROSSWALK_APPROVAL_HASH_MISMATCH');
  }
  return approvals;
}

function checkReviewDate(date: string, row: M2Row, checkedAt: string, code: string) {
  if (date > sastDay(checkedAt) || (row.source.capturedAt && date < sastDay(row.source.capturedAt))) refuse(code);
}

function approvalDates(input: AdmissionInput, baseline: M2Row[], file: FounderFile, snapshotSha256: string) {
  const tiers = datedTierReviews(input.historical);
  const approvals = approvedCrosswalks(input, file);
  const dates = new Map(baseline.flatMap(row => {
    const date = historicDecision(row, tiers, approvals);
    if (!date) return [];
    checkReviewDate(date, row, input.checkedAt, 'M2_PRIOR_REVIEW_DATE_INVALID');
    return [[m2ClaimHash(row), date] as const];
  }));
  if (!input.prior) return dates;
  const previous = m2StrictEnvelopeSchema.parse(input.prior.package);
  const payload = m2PayloadSchema.parse(previous.payload);
  const evidence = m2ValidationEvidence.parse(input.prior.evidence);
  assertEqual(payload, previous.payload, 'M2_PRIOR_PACKAGE_INVALID');
  if (previous.packageSha256 !== publicationValueHash(payload)
    || payload.canonicalSnapshotSha256 !== snapshotSha256 || publicationValueHash(evidence.canonical) !== snapshotSha256) {
    refuse('M2_PRIOR_PACKAGE_INVALID');
  }
  assertEqual(payload.rows.map(m2ClaimHash).sort(), baseline.map(m2ClaimHash).sort(), 'M2_PRIOR_CLAIMS_MISMATCH');
  const receipts = new Map(evidence.founderDecisions.map(decision => [decision.decisionSha256, decision]));
  if (receipts.size !== evidence.founderDecisions.length) refuse('M2_PRIOR_REVIEW_MISMATCH');
  for (const row of payload.rows) {
    if (!row.founderReview) continue;
    const sha = m2ClaimHash(row);
    const receipt = receipts.get(row.founderReview.decisionSha256);
    if (!receipt || receipt.cabinetIdentity || receipt.cabinetLabel || receipt.claimSha256 !== sha || receipt.reviewedOn !== row.founderReview.reviewedOn) refuse('M2_PRIOR_REVIEW_MISMATCH');
    checkReviewDate(receipt.reviewedOn, row, input.checkedAt, 'M2_PRIOR_REVIEW_DATE_INVALID');
    dates.set(sha, receipt.reviewedOn);
  }
  return dates;
}

function checkReuse(file: FounderFile, plan: ReturnType<typeof identityPlan>, snapshotSha256: string, checkedAt: string,
  proposal: M2Row[]) {
  const decisions = file.identityReuse ?? [];
  if (new Set(decisions.map(row => row.authorityKey)).size !== decisions.length
    || new Set(decisions.map(row => row.entityId)).size !== decisions.length) refuse('M2_DUPLICATE_IDENTITY_REUSE');
  const candidates = new Set(plan.reuse.map(row => publicationValueHash([row.authorityKey, row.entityId, row.claimSha256])));
  const sourceDates = new Map(proposal.map(row => [m2ClaimHash(row), row.source.capturedAt]));
  for (const row of decisions) {
    const source = sourceDates.get(row.claimSha256);
    if (row.canonicalSnapshotSha256 !== snapshotSha256 || !source || row.reviewedOn < sastDay(source)
      || row.reviewedOn > sastDay(checkedAt)
      || !candidates.has(publicationValueHash([row.authorityKey, row.entityId, row.claimSha256]))) refuse('M2_IDENTITY_REUSE_MISMATCH');
  }
  return decisions;
}

const sastDay = (iso: string) => new Date(Date.parse(iso) + 7_200_000).toISOString().slice(0, 10);

function applyCabinetIdentity(row: M2CabinetRow, decision: M2CabinetIdentityDecision): M2CabinetRow {
  if (row.data.parliamentKey || row.data.matchType || row.data.canonicalId) refuse('M2_CABINET_IDENTITY_CLAIM_MISMATCH');
  if (cabinetLabelHeld(row.data)) refuse('M2_CABINET_LABEL_HOLD');
  const data: M2CabinetRow['data'] = { ...row.data, matchType: 'founder', parliamentKey: null };
  if (decision.kind === 'member') data.parliamentKey = decision.authorityKey;
  else data.canonicalId = decision.kind === 'new_person' ? decision.proposedId : decision.entityId;
  return { ...row, data };
}

function applyCabinetLabel(row: M2CabinetRow, decision: M2CabinetLabelDecision): M2CabinetRow {
  if (!row.data.hold || !cabinetLabelComplete(decision)) refuse('M2_CABINET_LABEL_MISMATCH');
  const { office, portfolio } = decision;
  return { ...row, data: { ...row.data, founderLabel: { office, portfolio } } };
}

type CabinetReview = Pick<Decision, 'cabinetIdentity' | 'cabinetLabel'>;

function applyCabinetDecisions(proposal: M2Row[], file: FounderFile) {
  const supplied: CabinetReview[] = [
    ...(file.cabinetIdentity ?? []).map(cabinetIdentity => ({ cabinetIdentity })),
    ...(file.cabinetLabel ?? []).map(cabinetLabel => ({ cabinetLabel })),
  ];
  const replacements = new Map<number, CabinetReview & { row: M2CabinetRow }>();
  for (const review of supplied) {
    const decision = (review.cabinetIdentity ?? review.cabinetLabel)!;
    const indexes = proposal.flatMap((row, index) => row.kind === 'cabinet_entry' && row.source.locator === decision.profile ? [index] : []);
    if (indexes.length !== 1) refuse('M2_CABINET_IDENTITY_PROFILE_MISMATCH');
    const index = indexes[0];
    if (replacements.has(index)) refuse('M2_DUPLICATE_DECISION');
    const row = proposal[index];
    if (row.kind !== 'cabinet_entry' || !matchesCabinetDecision(row, decision)) refuse('M2_CABINET_IDENTITY_CLAIM_MISMATCH');
    const confirmed = review.cabinetIdentity ? applyCabinetIdentity(row, review.cabinetIdentity) : applyCabinetLabel(row, review.cabinetLabel!);
    replacements.set(index, { ...review, row: confirmed });
  }
  return replacements;
}

function reviewedRows(input: AdmissionInput, proposal: M2Row[], dates: Map<string, string>, file: FounderFile,
  lists: M2BatchLists) {
  const supplied = [...file.decisions.map(decision => ({ ...decision, batch: undefined })),
    ...expandM2Batches(lists, file.batches ?? [])];
  const decisions = new Map(supplied.map(decision => [decision.claimSha256, decision]));
  if (decisions.size !== supplied.length) refuse('M2_DUPLICATE_DECISION');
  const known = new Set(proposal.filter(hasReviewableClaim).map(m2ClaimHash));
  for (const key of decisions.keys()) {
    if (!known.has(key)) refuse('M2_DECISION_CLAIM_MISMATCH');
  }
  const bound: Decision[] = [];
  const captures = new Map<string, Capture>();
  const cabinet = applyCabinetDecisions(proposal, file);
  const rows = proposal.map((row, index) => {
    const claimSha256 = m2ClaimHash(row);
    collectProof(row, claimSha256, input.checkedAt, captures);
    const confirmed = cabinet.get(index);
    if (confirmed) {
      const { row: linked, ...receipt } = confirmed;
      const decision = (receipt.cabinetIdentity ?? receipt.cabinetLabel)!;
      const { reviewedOn } = decision;
      checkReviewDate(reviewedOn, row, input.checkedAt, 'M2_DECISION_DATE_INVALID');
      const decisionSha256 = publicationValueHash(decision);
      bound.push({ claimSha256: m2ClaimHash(linked), reviewedOn, decisionSha256, ...receipt });
      return { ...linked, founderReview: { reviewedOn, decisionSha256 } };
    }
    const provided = decisions.get(claimSha256);
    const reviewedOn = provided?.reviewedOn ?? dates.get(claimSha256);
    if (!reviewedOn) return row;
    if (provided) checkReviewDate(reviewedOn, row, input.checkedAt, 'M2_DECISION_DATE_INVALID');
    const core = { reviewer: 'founder', reviewedOn, claimSha256 };
    const batch = provided?.batch;
    const decision = { reviewedOn, claimSha256,
      decisionSha256: publicationValueHash(batch ? { ...core, batch } : core), ...(batch ? { batch } : {}) };
    bound.push(decision);
    return { ...row, founderReview: { reviewedOn, decisionSha256: decision.decisionSha256 } };
  });
  return { rows, founderDecisions: bound, captures: [...captures.values()] };
}

function sealProposal(input: AdmissionInput, proposal: M2Row[], dates: Map<string, string>, file: FounderFile,
  lists: M2BatchLists, canonical: M2CanonicalSnapshot, identityReuse: M2ReuseDecision[]) {
  const { rows, ...receipts } = reviewedRows(input, proposal, dates, file, lists);
  const evidence = m2ValidationEvidence.parse({ canonical, ...receipts, ...(identityReuse.length ? { identityReuse } : {}) });
  const payload = m2PayloadSchema.parse({
    version: 'entity-publication-m2-v1', canonicalSnapshotSha256: publicationValueHash(canonical), rows,
  });
  const packageSha256 = publicationValueHash(payload);
  const envelope = { payload, packageSha256 };
  const audit = validateM2Publication(envelope, { expectedPackageSha256: packageSha256, checkedAt: input.checkedAt, evidence });
  if (audit.code) refuse(audit.code);
  return { envelope, evidence, audit };
}

function draftProposal(input: AdmissionInput, carry: ReturnType<typeof m2CarryForwardReport> | null, rows: M2Row[]) {
  if (!input.remaining) return rows;
  if (!carry) refuse('M2_REMAINING_REQUIRES_REFRESH');
  const departures = planDepartures(carry);
  const enriched = rows.map(row => departures.get(m2ClaimHash(row)) ?? row);
  return input.remaining.commission ? commissionRows(enriched, input.remaining.commission) : enriched;
}

function proposedBatches(rows: M2Row[], audit: ReturnType<typeof sealProposal>['audit']) {
  const eligible = (kind: M2Row['kind']) => rows.flatMap((row, index) =>
    row.kind === kind && audit.rows[index].codes.every(code => code === 'FOUNDER_REVIEW_MISSING') ? [m2ClaimHash(row)] : []);
  return { CABINET: m2ExactBatch(eligible('cabinet_entry')), DIRECTORY_DEPARTURES: m2ExactBatch(eligible('roster_departure')) };
}

function reviewRemaining(rows: M2Row[], refresh: NonNullable<ReturnType<typeof checkedRefresh>>,
  commission: M2CommissionInput | undefined, canonical: M2CanonicalSnapshot, occupiedPlans: string[],
  batches: ReturnType<typeof proposedBatches>) {
  return {
    batches,
    departures: rows.filter(row => row.kind === 'roster_departure'),
    cabinetGaps: cabinetGapPlans(rows, canonical, occupiedPlans),
    cabinetLabelHolds: cabinetLabelReviews(rows, refresh),
    commission: commission ?? null,
  };
}

/** Reconstruct claims from the pinned inputs. New batches require separate exact approvals. */
export function buildM2AdmissionEvidence(input: AdmissionInput) {
  m2Timestamp.parse(input.checkedAt);
  const canonical = m2CanonicalSnapshot.parse(input.snapshot);
  const canonicalSnapshotSha256 = publicationValueHash(canonical);
  const baseline = releaseRows(checkHistorical(input));
  const file = founderDecisionFile.parse(input.decisionFile);
  const dates = approvalDates(input, baseline, file, canonicalSnapshotSha256);
  const refresh = checkedRefresh(input, baseline);
  const carryForward = refresh ? m2CarryForwardReport(baseline, refresh, new Set(dates.keys())) : null;
  const proposal = draftProposal(input, carryForward, refresh?.rows ?? baseline);
  const plan = identityPlan(proposal, canonical, m2ClaimHash);
  const identityReuse = checkReuse(file, plan, canonicalSnapshotSha256, input.checkedAt, proposal);
  const baselineLists = carryForward?.batches ?? {};
  let built: ReturnType<typeof sealProposal>;
  let remaining = null;
  if (input.remaining && refresh) {
    const rosterBatches = file.batches?.filter(row => row.kind === 'CARRY_FORWARD' || row.kind === 'EXACT_ROSTER');
    const preliminary = sealProposal(input, proposal, dates, { ...file, batches: rosterBatches, cabinetIdentity: undefined, cabinetLabel: undefined }, baselineLists, canonical, identityReuse);
    const batches = proposedBatches(proposal, preliminary.audit);
    built = sealProposal(input, proposal, dates, file, { ...baselineLists, ...batches }, canonical, identityReuse);
    const unresolved = proposal.filter((row, index) => row.kind !== 'cabinet_entry' || built.audit.rows[index].verdict !== 'pass');
    remaining = reviewRemaining(unresolved, refresh, input.remaining.commission, canonical,
      plan.people.flatMap(row => row.proposedId ? [row.proposedId] : []), batches);
  } else built = sealProposal(input, proposal, dates, file, baselineLists, canonical, identityReuse);
  const { envelope, evidence, audit } = built;
  const reviewQueue = envelope.payload.rows.flatMap((row, index) => row.founderReview ? [] : [{
    index: index + 1, row, claimSha256: m2ClaimHash(row), codes: audit.rows[index].codes,
  }]);
  const verifiedPlan = { ...plan, people: plan.people.map(person => {
    const admittedRosterIdentity = audit.rows[person.rowNumber - 1]?.rosterIdentity;
    return admittedRosterIdentity ? { ...person, codes: [], proposedId: null, admittedRosterIdentity } : person;
  }) };
  return { envelope, evidence, audit, reviewQueue, carryForward, identityPlan: verifiedPlan, remaining };
}
