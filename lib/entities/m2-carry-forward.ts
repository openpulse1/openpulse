import { z } from 'zod';
import { isDirectoryClaim, m2DirectorySlot, type refreshM2Directories } from './m2-directory-refresh';
import { m2BatchKind, m2Digest, type M2Row } from './m2-publication-contract';
import { m2ClaimHash } from './m2-publication-validator';
import { publicationValueHash } from './publication-package';

type Refresh = ReturnType<typeof refreshM2Directories>;
export const m2BatchDecision = z.strictObject({
  kind: m2BatchKind, listSha256: m2Digest,
  reviewedBy: z.literal('founder'), reviewedOn: z.iso.date(),
});
export type BatchDecision = z.infer<typeof m2BatchDecision>;
type ReviewStatus = BatchDecision['kind'] | 'CHANGED' | 'NEEDS_REVIEW' | 'HELD' | 'UNCHANGED_APPROVED';
type Side = { row: M2Row; claimSha256: string; directoryRecord: unknown } | null;
type Change = { slot: string; before: Side; after: Side; status: ReviewStatus };

function sourceRecord(row: M2Row, register: Refresh['beforeByKey'], cabinet: Refresh['beforeCabinetByLocator']) {
  if (row.kind === 'roster_link') return register.get(row.data.identity.authorityKey ?? '') ?? null;
  if (row.kind === 'cabinet_entry') return {
    office: cabinet.get(row.source.locator ?? '') ?? null,
    person: register.get(row.data.parliamentKey ?? '') ?? null,
  };
  return null;
}

function sides(rows: M2Row[], refresh: Refresh, before: boolean) {
  const bySlot = new Map<string, NonNullable<Side>>();
  const register = before ? refresh.beforeByKey : refresh.afterByKey;
  const cabinet = before ? refresh.beforeCabinetByLocator : refresh.afterCabinetByLocator;
  for (const row of rows.filter(isDirectoryClaim)) {
    const slot = m2DirectorySlot(row);
    if (bySlot.has(slot)) throw new Error('M2_DIRECTORY_SLOT_AMBIGUOUS');
    bySlot.set(slot, { row, claimSha256: m2ClaimHash(row), directoryRecord: sourceRecord(row, register, cabinet) });
  }
  return bySlot;
}

function substantive(side: NonNullable<Side>) {
  const { kind, data, source, dependencies } = side.row;
  const { url, locator, revoked } = source;
  return publicationValueHash({ kind, data, url, locator, revoked, dependencies, directoryRecord: side.directoryRecord });
}

function compare(before: Side, after: Side, approved: ReadonlySet<string>): ReviewStatus {
  if (!before || !after || substantive(before) !== substantive(after)) return 'CHANGED';
  const row = after.row;
  if (row.kind === 'roster_gap' || (row.kind === 'cabinet_entry' && (!row.data.parliamentKey || row.data.hold))) return 'HELD';
  if (approved.has(before.claimSha256)) {
    return before.claimSha256 === after.claimSha256 ? 'UNCHANGED_APPROVED' : 'CARRY_FORWARD';
  }
  if (row.kind === 'roster_link' && row.data.matchTier === 'exact') return 'EXACT_ROSTER';
  return 'NEEDS_REVIEW';
}

export function m2ExactBatch(claims: string[]) {
  const sorted = claims.toSorted();
  if (new Set(sorted).size !== sorted.length) throw new Error('M2_BATCH_DUPLICATE_CLAIM');
  return { count: sorted.length, listSha256: publicationValueHash(sorted), claims: sorted };
}

export type M2BatchLists = Partial<Record<BatchDecision['kind'], ReturnType<typeof m2ExactBatch>>>;

function exactList(changes: Change[], status: BatchDecision['kind']) {
  return m2ExactBatch(changes.flatMap(change => change.status === status && change.after ? [change.after.claimSha256] : []));
}

export function m2CarryForwardReport(baseline: M2Row[], refresh: Refresh, approved: ReadonlySet<string>) {
  const before = sides(baseline, refresh, true);
  const after = sides(refresh.rows, refresh, false);
  const changes = [...new Set([...before.keys(), ...after.keys()])].sort().map((slot): Change => {
    const prior = before.get(slot) ?? null;
    const fresh = after.get(slot) ?? null;
    return { slot, before: prior, after: fresh, status: compare(prior, fresh, approved) };
  });
  return {
    changes, membershipDrift: refresh.membershipDrift,
    exactPreviously: baseline.filter(row => row.kind === 'roster_link' && row.data.matchTier === 'exact').length,
    batches: { CARRY_FORWARD: exactList(changes, 'CARRY_FORWARD'), EXACT_ROSTER: exactList(changes, 'EXACT_ROSTER') },
  };
}

export function expandM2Batches(lists: M2BatchLists, batches: BatchDecision[]) {
  if (new Set(batches.map(batch => batch.kind)).size !== batches.length) throw new Error('M2_DUPLICATE_BATCH_DECISION');
  return batches.flatMap(batch => {
    const list = lists[batch.kind];
    if (!list?.count || list.listSha256 !== batch.listSha256) throw new Error('M2_BATCH_LIST_HASH_MISMATCH');
    return list.claims.map(claimSha256 => ({ claimSha256, reviewedOn: batch.reviewedOn, reviewedBy: batch.reviewedBy,
      batch: { kind: batch.kind, listSha256: batch.listSha256 } }));
  });
}
