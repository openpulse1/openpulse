import { createHash } from 'node:crypto';
import { z } from 'zod';
import { authorityKey, sha256, stableJson } from './discovery';
import { CABINET_DIRECTORY_URL, linkCabinetToParliament, parseCabinetDirectory } from './connectors/cabinet';
import { PARLIAMENT_MEMBERS_URL, PARLIAMENT_POLICY, parseParliamentDirectory, parseParliamentMembers } from './connectors/parliament';
import { parliamentNameKey, reconcileParliamentRoster } from './connectors/parliament-roster';
import { POLICE_OFFICE_REVIEW } from './connectors/police-office';
import { publicationValueHash } from './publication-package';

export const MADLANGA_MEDIA_URL = 'https://criminaljusticecommission.org.za/media';
const REVIEW_DRAFT = 'MADLANGA-DRAFT-1.md';
const approvedTiers = z.array(z.object({ accepted: z.array(z.object({
  house: z.string(), row: z.number().int(), tier: z.enum(['A', 'B']),
})) }));
const proposalSchema = z.array(z.object({
  house: z.string(), row: z.number().int(), roster_name: z.string(), party: z.string(), tier: z.enum(['A', 'B', 'C']),
}));

export function checkedReviewTable(draft: string, heading: string, header: string[]) {
  const sections = draft.split(/^## /mu);
  const section = sections.find(part => part.split('\n', 1)[0].trim() === heading);
  const lines = section?.split(/\r?\n/u).filter(line => line.startsWith('|'));
  const cells = (line: string) => line.slice(1, -1).split('|').map(value => value.trim().replaceAll('**', ''));
  if (!lines || lines.length < 3 || stableJson(cells(lines[0])) !== stableJson(header)
    || !cells(lines[1]).every(value => /^:?-{3,}:?$/u.test(value))) throw new Error('REVIEWED_TABLE_LAYOUT_CHANGED');
  const rows = lines.slice(2).map(cells);
  if (rows.some(row => row.length !== header.length || row.some(value => !value))) throw new Error('REVIEWED_TABLE_LAYOUT_CHANGED');
  return rows;
}

function madlangaPackage(draft: string) {
  const read = (heading: string, header: string[]) => checkedReviewTable(draft, heading, header);
  const body = read('The body', ['Field', 'Value (as stated)', 'Source'])
    .map(([field, value, sourceReference]) => ({ field, value, sourceReference }));
  const appointments = read('Office holders of the commission', ['Person', 'Role (as stated)', 'Dates', 'Source'])
    .map(([name, role, datesAsReviewed, sourceReference]) => ({ name, role, datesAsReviewed, sourceReference }));
  const [firm] = appointments.filter(entry => entry.role === 'Attorneys for the commission');
  const officeHolders = appointments.filter(entry => entry !== firm);
  const participants = read('Witnesses and persons of interest named by the commission', [
    'Person', 'Relationship to the commission (as stated)', 'Other facts stated', 'Source',
  ]).map(([name, roleAsReviewed, otherFactsAsReviewed, sourceReference]) => ({
    name, roleAsReviewed, otherFactsAsReviewed: otherFactsAsReviewed === '—' ? null : otherFactsAsReviewed,
    sourceReference, sourceUrl: MADLANGA_MEDIA_URL,
  }));
  const matters = read('Matters (each separate unless a source links them)', ['#', 'Matter', 'Stated facts', 'Source'])
    .map(([reviewReference, title, factsAsReviewed, sourceReference]) => ({
      reviewReference, title, factsAsReviewed, sourceReference, authorityAnchor: null,
    }));
  const relationships = read('Relationships (fixed vocabulary, as stated)', ['Subject', 'Relationship', 'Object', 'Source'])
    .map(([subject, relationAsReviewed, object, sourceReference]) => ({ subject, relationAsReviewed, object, sourceReference }));

  if (body.filter(item => item.field === 'Official name').length !== 1 || !firm
    || new Set(appointments.map(item => item.name)).size !== 7
    || new Set(participants.map(item => item.name)).size !== 16
    || matters.length !== 13 || matters.some((item, index) => item.reviewReference !== 'MM' + (index + 1))) {
    throw new Error('MADLANGA_REVIEW_COUNTS_MISMATCH');
  }
  // Tie a protected witness alias only to the name disclosed by the commission.
  const witnesses = participants.filter(entry => /testified as Witness D/u.test(entry.roleAsReviewed));
  if (witnesses.length !== 1 || witnesses[0].name !== 'Marius van der Merwe') throw new Error('WITNESS_DISCLOSURE_MISMATCH');
  return {
    source: { url: MADLANGA_MEDIA_URL, reviewedFile: REVIEW_DRAFT, reviewedFileSha256: sha256(draft) },
    body, officeHolders, legalRepresentative: firm, participants, matters, relationships,
    disclosedWitnesses: [{ alias: 'Witness D', name: witnesses[0].name }],
  };
}

function rosterKey(row: { house: string; row: number }) {
  return stableJson([row.house, row.row]);
}

type ReviewedInputs = {
  roster: unknown; directory: string; parliamentRetrievedAt: string; tiers: [unknown, unknown]; gapProposals: unknown;
  cabinet: string; cabinetRetrievedAt: string; madlangaDraft: string;
};

export function buildReviewedM2(inputs: ReviewedInputs) {
  const parliament = parseParliamentMembers(inputs.directory, inputs.parliamentRetrievedAt);
  // Use the connector's reconciler, including its reviewed-party and duplicate checks.
  const rosterDirectory = parseParliamentDirectory(inputs.directory);
  const reconciliation = reconcileParliamentRoster(inputs.roster, rosterDirectory, inputs.tiers);
  const tierOf = new Map(proposalSchema.parse(inputs.gapProposals).map(row => [rosterKey(row), row]));
  const approved = new Map(approvedTiers.parse(inputs.tiers).flatMap(file =>
    file.accepted.map(row => [rosterKey(row), row.tier] as const)));
  const authority = (authorityId: string) => authorityKey(PARLIAMENT_POLICY.registerId, authorityId);
  const linked = reconciliation.matched.map(entry => {
    const key = rosterKey(entry.roster);
    const matchTier = entry.matchType === 'exact' ? 'exact' : approved.get(key);
    if (!matchTier || (matchTier !== 'exact' && matchTier !== tierOf.get(key)?.tier)) throw new Error('UNACCEPTED_REVIEW_TIER');
    return {
      authorityKey: authority(entry.directory.authorityId), officialName: entry.directory.name, rosterName: entry.roster.name,
      house: entry.roster.house, party: entry.roster.party, matchTier, sourceUrl: PARLIAMENT_MEMBERS_URL,
    };
  });
  const gaps = reconciliation.unmatched.map(({ roster }) => {
    const review = tierOf.get(rosterKey(roster));
    if (review?.tier !== 'C' || review.roster_name !== roster.name || review.party !== roster.party) {
      throw new Error('UNRECONCILED_ROSTER_REVIEW');
    }
    return { name: roster.name, house: roster.house, party: roster.party, tier: review.tier,
      reason: 'UNACCEPTED_TIER_C', sourceUrl: PARLIAMENT_MEMBERS_URL };
  });
  const rosterAuthorities = new Set(linked.map(entry => entry.authorityKey));
  if (rosterAuthorities.size !== linked.length) throw new Error('DUPLICATE_PARLIAMENT_BINDING');

  const cabinet = parseCabinetDirectory(inputs.cabinet, CABINET_DIRECTORY_URL, inputs.cabinetRetrievedAt);
  const crosswalk = linkCabinetToParliament(cabinet.records, rosterDirectory, reconciliation);
  const executive = crosswalk.map(entry => {
    const personKey = entry.parliamentAuthorityId ? authority(entry.parliamentAuthorityId) : null;
    if (personKey && !rosterAuthorities.has(personKey)) throw new Error('CABINET_LINK_OUTSIDE_ROSTER');
    return {
      name: entry.name, personKey, matchType: entry.matchType,
      listedOffice: entry.listedOffice, office: entry.office, portfolio: entry.portfolio, issue: entry.issue, gap: entry.gap,
      effectiveDate: entry.effectiveDate, departureDate: entry.departureDate,
      sourceUrl: CABINET_DIRECTORY_URL, officialProfileUrl: entry.profileUrl,
    };
  });

  const { facts, ...policeReview } = POLICE_OFFICE_REVIEW;
  const policeFacts = facts.map(({ parliamentAuthorityId, supportingDocument, ...fact }) => {
    const personKey = parliamentAuthorityId ? authority(parliamentAuthorityId) : null;
    if (personKey && !rosterAuthorities.has(personKey)) throw new Error('POLICE_LINK_OUTSIDE_ROSTER');
    return {
      ...fact, personKey, supportingDocument: supportingDocument
        ? { url: supportingDocument.url, publicationDate: supportingDocument.publicationDate,
            originalSha256: supportingDocument.originalSha256, physicalPage: supportingDocument.physicalPage }
        : null,
    };
  });
  const payload = {
    version: 'm2-reviewed-package-v1',
    parliament: { source: parliament.receipt, directoryMembers: rosterDirectory.length, linked, gaps },
    cabinet: { source: { url: cabinet.sourceUrl, retrievedAt: cabinet.retrievedAt, sha256: cabinet.sourceSha256 }, entries: executive },
    madlanga: madlangaPackage(inputs.madlangaDraft), police: { ...policeReview, facts: policeFacts },
  };
  return { payload, packageSha256: publicationValueHash(payload), parliament,
    replay: { parliament: publicationValueHash(reconciliation), cabinet: publicationValueHash(crosswalk) } };
}

export type ReviewedM2 = ReturnType<typeof buildReviewedM2>['payload'];

export function compareOfficialCounts(data: ReviewedM2) {
  const linked = data.parliament.linked;
  const countTier = (tier: string) => linked.filter(row => row.matchTier === tier).length;
  const counts = {
    roster: { official: 450, observed: linked.length + data.parliament.gaps.length, linked: linked.length,
      exact: countTier('exact'), tierA: countTier('A'), tierB: countTier('B'), gapsByTier: { C: data.parliament.gaps.length } },
    cabinet: { official: 78, observed: data.cabinet.entries.length,
      linked: data.cabinet.entries.filter(row => row.personKey !== null).length,
      gaps: data.cabinet.entries.filter(row => row.personKey === null).length,
      linkedWithUsableOffice: data.cabinet.entries.filter(row => row.personKey && row.office !== null).length,
      linkedOfficeLabelHolds: data.cabinet.entries.filter(row => row.personKey && row.office === null).length },
    madlanga: { bodies: 1, officeHolders: data.madlanga.officeHolders.length, participants: data.madlanga.participants.length,
      matters: data.madlanga.matters.length, authoritativeMatterAnchors: data.madlanga.matters.filter(row => row.authorityAnchor).length },
    police: { facts: data.police.facts.length, verifiedOn: data.police.verifiedOn, reviewDue: data.police.reviewDue },
  };
  const { roster, cabinet, madlanga, police } = counts;
  const pass = roster.observed === 450 && roster.linked === 444 && roster.exact === 353 && roster.tierA === 54
    && roster.tierB === 37 && roster.gapsByTier.C === 6 && cabinet.observed === 78 && cabinet.linked === 58
    && cabinet.gaps === 20 && madlanga.participants === 16 && madlanga.matters === 13 && police.facts === 2;
  return { verdict: pass ? 'pass' as const : 'fail' as const, ...counts };
}

export function exactRosterIdentity(data: ReviewedM2, name: string) {
  const key = parliamentNameKey(name);
  const matches = data.parliament.linked.filter(row => [row.officialName, row.rosterName].some(value => parliamentNameKey(value) === key));
  return matches.length === 1 ? matches[0] : null;
}

function sample<T>(rows: readonly T[], size: number, seed: string, key: (row: T) => string): T[] {
  const rank = (row: T) => createHash('sha256').update(stableJson([seed, key(row)])).digest('hex');
  return rows.map(row => ({ row, rank: rank(row) })).sort((a, b) => a.rank.localeCompare(b.rank)).slice(0, size).map(item => item.row);
}

export function spotCheckRows(data: ReviewedM2, seed: string) {
  return [
    ...sample(data.parliament.linked, 40, seed, row => row.authorityKey).map(row =>
      ['Parliament link', row.rosterName, row.officialName, row.house, row.party, row.matchTier, row.sourceUrl, 'Parliament directory']),
    ...data.parliament.gaps.map(row =>
      ['Parliament gap', row.name, '', row.house, row.party, 'Tier C gap', row.sourceUrl, 'Check official roster and directory']),
    ...sample(data.cabinet.entries.filter(row => row.personKey !== null), 10, seed, row => row.officialProfileUrl).map(row =>
      ['Cabinet link', row.name, data.parliament.linked.find(mp => mp.authorityKey === row.personKey)!.officialName, '', '',
        [row.listedOffice, row.portfolio, row.issue].filter(Boolean).join(' / '), row.sourceUrl, row.officialProfileUrl]),
    ...data.madlanga.participants.map(row =>
      ['Madlanga participant', row.name, '', '', '', row.roleAsReviewed, row.sourceUrl, row.sourceReference]),
  ];
}

export function csv(rows: string[][]) {
  const cell = (value: string) => {
    const safe = /^\s*[=+@-]/u.test(value) ? "'" + value : value;
    return '"' + safe.replaceAll('"', '""') + '"';
  };
  return rows.map(row => row.map(cell).join(',')).join('\r\n') + '\r\n';
}
