import { z } from 'zod';
import { CABINET_DIRECTORY_URL } from './connectors/cabinet';
import { PARLIAMENT_MEMBERS_URL, PARLIAMENT_POLICY, parseParliamentDirectory } from './connectors/parliament';
import { reconcileParliamentRoster } from './connectors/parliament-roster';
import { authorityKey } from './discovery';
import {
  m2CanonicalSnapshot, m2Digest, m2PayloadSchema, m2Timestamp, m2ValidationEvidence,
  type M2Row, type M2ValidationEvidence,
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
});
export const m2DirectoryArchives = z.strictObject({
  version: z.literal('m2-directory-archives-v1'),
  parliament: z.strictObject({ url: z.literal(PARLIAMENT_MEMBERS_URL), sha256: m2Digest, retrievedAt: m2Timestamp }),
  cabinet: z.strictObject({ url: z.literal(CABINET_DIRECTORY_URL), sha256: m2Digest, retrievedAt: m2Timestamp }),
});

type Inputs = Parameters<typeof buildReviewedM2>[0];
type Rehearsal = ReturnType<typeof buildReviewedM2>['payload'];
type Fresh = Pick<Inputs, 'directory' | 'parliamentRetrievedAt' | 'cabinet' | 'cabinetRetrievedAt'>;
type Decision = M2ValidationEvidence['founderDecisions'][number];
type Capture = M2ValidationEvidence['captures'][number];
export type AdmissionInput = {
  rehearsal: { payload: Rehearsal; packageSha256: string };
  historical: Inputs;
  frozenCrosswalks: Record<'parliament' | 'cabinet', { rowHash: string; fileSha256: string }>;
  snapshot: unknown;
  decisionFile: unknown;
  fresh?: Fresh;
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

const rowAuthorityKey = (id: string) => authorityKey(PARLIAMENT_POLICY.registerId, id);

function datedTierReviews(input: Inputs) {
  const replay = reconcileParliamentRoster(input.roster, parseParliamentDirectory(input.directory), input.tiers);
  return new Map(replay.matched.flatMap(row => row.matchType === 'reviewed'
    ? [[rowAuthorityKey(row.directory.authorityId), row.review] as const] : []));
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

function proposalRows(input: AdmissionInput, historical: Rehearsal) {
  if (!input.fresh) return releaseRows(historical);
  if (!currentCapture(input.fresh.parliamentRetrievedAt, input.checkedAt)
    || !currentCapture(input.fresh.cabinetRetrievedAt, input.checkedAt)) refuse('M2_REFRESH_CAPTURE_STALE_OR_FUTURE');
  return releaseRows(buildReviewedM2({ ...input.historical, ...input.fresh }).payload);
}

function reviewedRows(input: AdmissionInput, proposal: M2Row[], baseline: M2Row[]) {
  const file = founderDecisionFile.parse(input.decisionFile);
  const decisions = new Map(file.decisions.map(decision => [decision.claimSha256, decision]));
  const approvals = new Map(file.crosswalks.map(item => [item.kind, item]));
  if (decisions.size !== file.decisions.length || approvals.size !== file.crosswalks.length) refuse('M2_DUPLICATE_DECISION');
  for (const item of approvals.values()) {
    const expected = item.kind === 'cabinet' ? input.frozenCrosswalks.cabinet.fileSha256 : input.frozenCrosswalks.parliament.fileSha256;
    if (expected !== item.fileSha256) refuse('M2_CROSSWALK_APPROVAL_HASH_MISMATCH');
  }

  const historical = new Set(baseline.map(m2ClaimHash));
  const known = new Set(proposal.filter(hasReviewableClaim).map(m2ClaimHash));
  for (const key of decisions.keys()) {
    if (!known.has(key)) refuse('M2_DECISION_CLAIM_MISMATCH');
  }
  const tierReviews = datedTierReviews(input.historical);
  const bound: Decision[] = [];
  const captures = new Map<string, Capture>();
  const rows = proposal.map(row => {
    const claimSha256 = m2ClaimHash(row);
    directoryProof(row, claimSha256, input.checkedAt, captures);
    const provided = decisions.get(claimSha256);
    const reviewedOn = provided?.reviewedOn
      ?? (historical.has(claimSha256) ? historicDecision(row, tierReviews, approvals) : undefined);
    if (!reviewedOn) return row;
    const decision = { reviewedOn, claimSha256, decisionSha256: publicationValueHash({ reviewer: 'founder', reviewedOn, claimSha256 }) };
    bound.push(decision);
    return { ...row, founderReview: { reviewedOn, decisionSha256: decision.decisionSha256 } };
  });
  return { rows, founderDecisions: bound, captures: [...captures.values()] };
}

/** Reconstruct claim bytes from frozen inputs. Unverified rows never receive a receipt. */
export function buildM2AdmissionEvidence(input: AdmissionInput) {
  const checkedAt = m2Timestamp.parse(input.checkedAt);
  const canonical = m2CanonicalSnapshot.parse(input.snapshot);
  const historical = checkHistorical(input);
  const baseline = releaseRows(historical);
  const proposal = proposalRows(input, historical);
  const { rows, ...receipts } = reviewedRows(input, proposal, baseline);
  const evidence = m2ValidationEvidence.parse({ canonical, ...receipts });
  const payload = m2PayloadSchema.parse({
    version: 'entity-publication-m2-v1', canonicalSnapshotSha256: publicationValueHash(canonical), rows,
  });
  const packageSha256 = publicationValueHash(payload);
  const envelope = { payload, packageSha256 };
  const audit = validateM2Publication(envelope, { expectedPackageSha256: packageSha256, checkedAt, evidence });
  if (audit.code) refuse(audit.code);
  const reviewQueue = rows.flatMap((row, index) => row.founderReview ? [] : [{
    index: index + 1, row, claimSha256: m2ClaimHash(row), codes: audit.rows[index].codes,
  }]);
  return { envelope, evidence, audit, reviewQueue };
}
