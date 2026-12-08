import { z } from 'zod';
import { CABINET_DIRECTORY_URL } from './connectors/cabinet';
import { PARLIAMENT_MEMBERS_URL, PARLIAMENT_POLICY, parseParliamentDirectory } from './connectors/parliament';
import { reconcileParliamentRoster } from './connectors/parliament-roster';
import { expandM2Batches, m2BatchDecision, m2CarryForwardReport } from './m2-carry-forward';
import { m2RosterAuthorityKey, refreshM2Directories, type FreshM2Directories } from './m2-directory-refresh';
import { identityPlan, type M2ReuseDecision } from './m2-identity-plan';
import {
  m2CanonicalSnapshot, m2Digest, m2IdentityReuseDecision, m2PayloadSchema, m2StrictEnvelopeSchema, m2Timestamp, m2ValidationEvidence,
  type M2CanonicalSnapshot, type M2Row, type M2ValidationEvidence,
} from './m2-publication-contract';
import { m2ClaimHash, validateM2Publication } from './m2-publication-validator';
import { adaptM2Rehearsal } from './m2-rehearsal-adapter';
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
  batches: z.array(m2BatchDecision).max(2).optional(),
  identityReuse: z.array(m2IdentityReuseDecision).max(1000).optional(),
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

function directoryProof(row: M2Row, claimSha256: string, checkedAt: string, captures: Map<string, Capture>) {
  if (row.kind !== 'roster_link' && row.kind !== 'cabinet_entry') return;
  const { url, captureSha256, capturedAt, revoked } = row.source;
  if (!url || !captureSha256 || !capturedAt || revoked || !currentCapture(capturedAt, checkedAt)) return;
  const key = publicationValueHash([url, captureSha256, capturedAt]);
  const proof = captures.get(key) ?? { url, captureSha256, capturedAt, revoked, kind: 'directory', claims: [] };
  proof.claims.push(claimSha256);
  captures.set(key, proof);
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
    if (!receipt || receipt.claimSha256 !== sha || receipt.reviewedOn !== row.founderReview.reviewedOn) refuse('M2_PRIOR_REVIEW_MISMATCH');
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

function reviewedRows(input: AdmissionInput, proposal: M2Row[], dates: Map<string, string>, file: FounderFile,
  carryForward: ReturnType<typeof m2CarryForwardReport> | null) {
  const supplied = [...file.decisions.map(decision => ({ ...decision, batch: undefined })),
    ...expandM2Batches(carryForward, file.batches ?? [])];
  const decisions = new Map(supplied.map(decision => [decision.claimSha256, decision]));
  if (decisions.size !== supplied.length) refuse('M2_DUPLICATE_DECISION');
  const known = new Set(proposal.filter(hasReviewableClaim).map(m2ClaimHash));
  for (const key of decisions.keys()) {
    if (!known.has(key)) refuse('M2_DECISION_CLAIM_MISMATCH');
  }
  const bound: Decision[] = [];
  const captures = new Map<string, Capture>();
  const rows = proposal.map(row => {
    const claimSha256 = m2ClaimHash(row);
    directoryProof(row, claimSha256, input.checkedAt, captures);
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

/** Reconstruct claim bytes from frozen inputs. A new capture requires an exact per-row or batch review. */
export function buildM2AdmissionEvidence(input: AdmissionInput) {
  const checkedAt = m2Timestamp.parse(input.checkedAt);
  const canonical: M2CanonicalSnapshot = m2CanonicalSnapshot.parse(input.snapshot);
  const canonicalSnapshotSha256 = publicationValueHash(canonical);
  const baseline = releaseRows(checkHistorical(input));
  const file = founderDecisionFile.parse(input.decisionFile);
  const dates = approvalDates(input, baseline, file, canonicalSnapshotSha256);
  const refresh = checkedRefresh(input, baseline);
  const proposal = refresh?.rows ?? baseline;
  const carryForward = refresh ? m2CarryForwardReport(baseline, refresh, new Set(dates.keys())) : null;
  const plan = identityPlan(proposal, canonical, m2ClaimHash);
  const identityReuse: M2ReuseDecision[] = checkReuse(file, plan, canonicalSnapshotSha256, checkedAt, proposal);
  const { rows, ...receipts } = reviewedRows(input, proposal, dates, file, carryForward);
  const evidence = m2ValidationEvidence.parse({ canonical, ...receipts, ...(identityReuse.length ? { identityReuse } : {}) });
  const payload = m2PayloadSchema.parse({
    version: 'entity-publication-m2-v1', canonicalSnapshotSha256, rows,
  });
  const packageSha256 = publicationValueHash(payload);
  const envelope = { payload, packageSha256 };
  const audit = validateM2Publication(envelope, { expectedPackageSha256: packageSha256, checkedAt, evidence });
  if (audit.code) refuse(audit.code);
  const reviewQueue = rows.flatMap((row, index) => row.founderReview ? [] : [{
    index: index + 1, row, claimSha256: m2ClaimHash(row), codes: audit.rows[index].codes,
  }]);
  return { envelope, evidence, audit, reviewQueue, carryForward, identityPlan: plan };
}
