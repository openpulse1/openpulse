import { CABINET_DIRECTORY_URL, linkCabinetToParliament, parseCabinetDirectory } from './connectors/cabinet';
import { PARLIAMENT_MEMBERS_URL, PARLIAMENT_POLICY, parseParliamentDirectory, type ParliamentDirectoryMember } from './connectors/parliament';
import { parliamentNameKey, parliamentRoster, reconcileParliamentRoster } from './connectors/parliament-roster';
import { authorityKey, sha256 } from './discovery';
import type { M2Row } from './m2-publication-contract';
import type { buildReviewedM2 } from './m2-reviewed-package';
import { publicationValueHash } from './publication-package';

type Inputs = Parameters<typeof buildReviewedM2>[0];
export type FreshM2Directories = Pick<Inputs, 'directory' | 'parliamentRetrievedAt' | 'cabinet' | 'cabinetRetrievedAt'>;
export const m2RosterAuthorityKey = (id: string) => authorityKey(PARLIAMENT_POLICY.registerId, id);
const rosterKey = (row: { name: string; house: string }) => publicationValueHash([row.house, row.name]);

type DirectoryValue = Omit<ParliamentDirectoryMember, 'id'>;
function directoryIndex(directory: ParliamentDirectoryMember[]) {
  return new Map(directory.map(({ id, ...data }) => [m2RosterAuthorityKey(String(id)), data]));
}

function freshReconciliation(historical: Inputs, prior: ParliamentDirectoryMember[], fresh: ParliamentDirectoryMember[]) {
  const old = reconcileParliamentRoster(historical.roster, prior, historical.tiers);
  const oldRows = new Map(prior.map(row => [String(row.id), row]));
  const newRows = new Map(fresh.map(row => [String(row.id), row]));
  const rosterNames = new Set(parliamentRoster.parse(historical.roster).map(row => parliamentNameKey(row.name)));
  const freshNames = new Set(fresh.map(row => parliamentNameKey(row.full_name)));
  const accepted = old.matched.flatMap(match => {
    if (match.matchType !== 'reviewed') return [];
    const before = oldRows.get(match.directory.authorityId);
    const after = newRows.get(match.directory.authorityId);
    if (!after || !before || before.full_name !== after.full_name || before.party !== after.party
      || rosterNames.has(parliamentNameKey(after.full_name)) || freshNames.has(parliamentNameKey(match.roster.name))) return [];
    return [match.review];
  });
  return reconcileParliamentRoster(historical.roster, fresh, { version: 'parliament-reviewed-matches-v1', accepted });
}

function directorySource(url: string, raw: string, capturedAt: string) {
  const base = { url, captureSha256: sha256(raw), capturedAt, revoked: false };
  return (locator: string) => ({ source: { ...base, locator }, founderReview: null, dependencies: [] });
}

export type DirectoryReviewValue = { authorityKey: string; before: DirectoryValue | null; after: DirectoryValue | null };

export function refreshM2Directories(historical: Inputs, fresh: FreshM2Directories, baseline: M2Row[]) {
  const prior = parseParliamentDirectory(historical.directory);
  const after = parseParliamentDirectory(fresh.directory);
  const beforeByKey = directoryIndex(prior);
  const afterByKey = directoryIndex(after);
  const membershipDrift: DirectoryReviewValue[] = [];
  const directoryKeys = new Set([...beforeByKey.keys(), ...afterByKey.keys()]);
  for (const key of directoryKeys) {
    const before = beforeByKey.get(key) ?? null;
    const current = afterByKey.get(key) ?? null;
    if (publicationValueHash(before) !== publicationValueHash(current)) membershipDrift.push({ authorityKey: key, before, after: current });
  }
  const olderCabinet = parseCabinetDirectory(historical.cabinet, CABINET_DIRECTORY_URL, historical.cabinetRetrievedAt);
  const newerCabinet = parseCabinetDirectory(fresh.cabinet, CABINET_DIRECTORY_URL, fresh.cabinetRetrievedAt);
  const beforeCabinetByLocator = new Map(olderCabinet.records.map(row => [row.profileUrl, row]));
  const afterCabinetByLocator = new Map(newerCabinet.records.map(row => [row.profileUrl, row]));

  const reconciliation = freshReconciliation(historical, prior, after);
  const tierC = new Set(baseline.flatMap(row => row.kind === 'roster_gap' ? [rosterKey(row.data)] : []));
  const source = directorySource(PARLIAMENT_MEMBERS_URL, fresh.directory, fresh.parliamentRetrievedAt);
  const rosterRows: M2Row[] = [];
  const linked = reconciliation.matched.filter(match => !tierC.has(rosterKey(match.roster)));
  const linkedIds = new Set(linked.map(row => row.directory.authorityId));
  for (const row of linked) {
    rosterRows.push({ kind: 'roster_link', ...source(row.directory.name), data: {
      identity: { authorityKey: m2RosterAuthorityKey(row.directory.authorityId), canonicalId: null },
      officialName: row.directory.name, rosterName: row.roster.name, house: row.roster.house, party: row.roster.party,
      matchTier: row.matchType === 'exact' ? 'exact' : row.review.tier,
    } });
  }
  const unmatched = [...reconciliation.unmatched.map(row => row.roster), ...reconciliation.matched.filter(row => tierC.has(rosterKey(row.roster))).map(row => row.roster)];
  for (const row of unmatched) {
    rosterRows.push({ kind: 'roster_gap', ...source(row.name), data: {
      name: row.name, house: row.house, party: row.party, tier: tierC.has(rosterKey(row)) ? 'C' : null,
    } });
  }

  const cabinetSource = directorySource(CABINET_DIRECTORY_URL, fresh.cabinet, fresh.cabinetRetrievedAt);
  const cabinetRows = linkCabinetToParliament(newerCabinet.records, after, { ...reconciliation, matched: linked }).map((row): M2Row => {
    const linkedId = row.parliamentAuthorityId && linkedIds.has(row.parliamentAuthorityId) ? row.parliamentAuthorityId : null;
    const matchType = row.matchType === 'exact' || row.matchType === 'reviewed' ? row.matchType : null;
    return { kind: 'cabinet_entry', ...cabinetSource(row.profileUrl), data: {
      name: row.name, parliamentKey: linkedId ? m2RosterAuthorityKey(linkedId) : null,
      matchType: linkedId ? matchType : null, listedOffice: row.listedOffice, office: row.office, portfolio: row.portfolio,
      hold: row.issue, effectiveDate: row.effectiveDate, departureDate: row.departureDate,
    } };
  });
  return {
    rows: [...rosterRows, ...cabinetRows, ...baseline.filter(row => !isDirectoryClaim(row))],
    membershipDrift, beforeByKey, afterByKey, beforeCabinetByLocator, afterCabinetByLocator,
  };
}

export function isDirectoryClaim(row: M2Row) {
  return row.kind === 'roster_link' || row.kind === 'roster_gap' || row.kind === 'cabinet_entry';
}

export function m2DirectorySlot(row: M2Row) {
  if (row.kind === 'roster_link') return 'roster:' + rosterKey({ ...row.data, name: row.data.rosterName });
  if (row.kind === 'roster_gap') return 'roster:' + rosterKey(row.data);
  if (row.kind === 'cabinet_entry') return 'cabinet:' + row.source.locator;
  throw new Error('M2_NOT_A_DIRECTORY_CLAIM');
}
