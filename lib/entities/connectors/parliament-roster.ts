import { z } from 'zod';
import type { ParliamentDirectoryMember } from './parliament';

export const parliamentHouse = z.enum(['National Assembly', 'National Council of Provinces']);
export const parliamentRoster = z.array(z.object({
  row: z.number().int().min(2),
  name: z.string().trim().min(1).max(256),
  party: z.string().trim().min(1).max(150),
  house: parliamentHouse,
}).strict()).max(1_000);

export type ParliamentRosterRow = z.infer<typeof parliamentRoster>[number];

const reviewedFile = z.object({
  version: z.literal('parliament-reviewed-matches-v1'),
  accepted: z.array(z.object({
    house: parliamentHouse,
    row: z.number().int().min(2),
    roster_name: z.string().trim().min(1).max(256),
    authority_id: z.string().regex(/^[1-9]\d*$/u),
    official_name: z.string().trim().min(1).max(256),
    reviewed_by: z.literal('founder'),
    reviewed_at: z.string().date(),
    tier: z.enum(['A', 'B']),
    rationale: z.string().trim().min(1).max(2_000),
  }).strict()).max(1_000),
}).strict();

export class ReviewedParliamentMatchError extends Error {
  constructor(readonly code: 'REVIEW_FILE_INVALID' | 'REVIEW_UNKNOWN_ID' | 'REVIEW_NAME_CONFLICT'
    | 'REVIEW_PARTY_CONFLICT' | 'REVIEW_DUPLICATE_CLAIM') {
    super(code);
    this.name = 'ReviewedParliamentMatchError';
  }
}

const rowKey = (row: Pick<ParliamentRosterRow, 'house' | 'row'>) => `${row.house}:${row.row}`;
type Review = z.infer<typeof reviewedFile>['accepted'][number];


const parties: Readonly<Record<string, string>> = {
  'african national congress (anc)': 'anc',
  'democratic alliance (da)': 'da',
  'umkhonto wesizwe': 'mk',
  'economic freedom fighters (eff)': 'eff',
  'inkatha freedom party (ifp)': 'ifp',
  'patriotic alliance (pa)': 'pa',
  'freedom front + (vryheidsfront plus, ff+)': 'ff plus',
  'united democratic movement (udm)': 'udm',
  'african christian democratic party (acdp)': 'acdp',
  'national coloured congress': 'ncc',
  'al jama-ah': "aljama'ah",
  'build one south africa': 'bosa',
  'african transformation movement (atm)': 'atm',
  'united africans transformation': 'uat',
  'pan africanist congress of azania (pac)': 'pac',
};

/** Only equivalent typography and casing. Word order, initials and diacritics remain significant. */
export function parliamentNameKey(value: string): string {
  return value.normalize('NFC').replace(/[‘’]/gu, "'").replace(/[‐‑]/gu, '-')
    .replace(/\s+/gu, ' ').trim().toLowerCase();
}

function partyKey(value: string): string {
  const key = parliamentNameKey(value);
  return Object.hasOwn(parties, key) ? parties[key] : key;
}

function memberSummary(member: ParliamentDirectoryMember) {
  return { authorityId: String(member.id), name: member.full_name, party: member.party };
}

function nameTokens(value: string) {
  return parliamentNameKey(value).normalize('NFD').replace(/\p{M}/gu, '').split(/[\s-]+/u);
}

// These hints belong only to the gap report. They are never inputs to identity links.
function variantHints(row: ParliamentRosterRow, directory: ParliamentDirectoryMember[]) {
  const words = nameTokens(row.name);
  if (words.length < 2) return [];
  return directory.filter(member => {
    const candidate = nameTokens(member.full_name);
    return partyKey(row.party) === partyKey(member.party)
      && candidate.at(-1) === words.at(-1)
      && words.slice(0, -1).some(word => word.length > 1 && candidate.slice(0, -1).includes(word));
  }).map(memberSummary);
}

/** Reconcile a private lookup roster. House is roster metadata and the directory has no house field. */
export function reconcileParliamentRoster(input: unknown, directory: ParliamentDirectoryMember[], reviewed?: unknown) {
  const roster = parliamentRoster.parse(input);
  const seenRows = new Set(roster.map(rowKey));
  if (seenRows.size !== roster.length || new Set(directory.map(member => member.id)).size !== directory.length) {
    throw new Error('PARLIAMENT_RECONCILIATION_DUPLICATE_KEY');
  }
  const byName = Map.groupBy(directory, member => parliamentNameKey(member.full_name));
  const comparisons = roster.map(row => ({ row, candidates: byName.get(parliamentNameKey(row.name)) ?? [] }));
  const claims = comparisons.flatMap(({ row, candidates }) =>
    candidates.filter(member => partyKey(member.party) === partyKey(row.party)));
  const contested = Map.groupBy(claims, member => member.id);
  const reviews = parseReviews(reviewed, roster, directory, comparisons);
  const matched = [];
  const unmatched = [];
  for (const { row, candidates } of comparisons) {
    const review = reviews.get(rowKey(row));
    if (review) {
      matched.push({ roster: row, directory: memberSummary(review.member), nameVariant: row.name !== review.member.full_name,
        matchType: 'reviewed' as const, review: review.entry });
      continue;
    }
    const member = candidates[0];
    const reason = exactMatchGap(row, candidates, contested);
    if (reason) {
      unmatched.push({ roster: row, reason, candidates: candidates.length
        ? candidates.map(memberSummary) : variantHints(row, directory) });
    } else {
      matched.push({ roster: row, directory: memberSummary(member), nameVariant: row.name !== member.full_name, matchType: 'exact' as const });
    }
  }
  const matchedIds = new Set(matched.map(row => row.directory.authorityId));
  return { matched, unmatched, directoryOnly: directory.map(memberSummary).filter(member => !matchedIds.has(member.authorityId)) };
}

function exactMatchGap(row: ParliamentRosterRow, candidates: ParliamentDirectoryMember[], claims: Map<number, ParliamentDirectoryMember[]>) {
  if (!candidates.length) return 'NO_EXACT_FULL_NAME';
  if (candidates.length > 1 || !parliamentNameKey(row.name).includes(' ')) return 'AMBIGUOUS_NAME';
  const member = candidates[0];
  if (partyKey(member.party) !== partyKey(row.party)) return 'PARTY_CONFLICT';
  if (claims.get(member.id)?.length !== 1) return 'MULTIPLE_ROSTER_CLAIMS';
  return null;
}

function parseReviews(
  input: unknown,
  roster: ParliamentRosterRow[],
  directory: ParliamentDirectoryMember[],
  comparisons: { row: ParliamentRosterRow; candidates: ParliamentDirectoryMember[] }[],
) {
  const matches = new Map<string, { member: ParliamentDirectoryMember; entry: Review }>();
  if (input === undefined) return matches;
  const files: unknown[] = Array.isArray(input) ? input : [input];
  const entries = files.flatMap(file => {
    const parsed = reviewedFile.safeParse(file);
    if (!parsed.success) throw new ReviewedParliamentMatchError('REVIEW_FILE_INVALID');
    return parsed.data.accepted;
  });
  const rows = new Map(roster.map(row => [rowKey(row), row]));
  const members = new Map(directory.map(member => [String(member.id), member]));
  // Reviews extend the exact results. A review cannot override a name claim,
  // even when that claim was left unresolved by the exact-match rules.
  const exactClaims = new Set(comparisons.flatMap(({ candidates }) => candidates.map(member => member.id)));
  const exactRows = new Set(comparisons.filter(({ candidates }) => candidates.length > 0).map(({ row }) => rowKey(row)));
  const reviewedIds = new Set<number>();
  for (const entry of entries) {
    const key = rowKey(entry);
    const member = members.get(entry.authority_id);
    if (!member) throw new ReviewedParliamentMatchError('REVIEW_UNKNOWN_ID');
    const row = rows.get(key);
    if (!row || parliamentNameKey(row.name) !== parliamentNameKey(entry.roster_name)
        || parliamentNameKey(member.full_name) !== parliamentNameKey(entry.official_name)) {
      throw new ReviewedParliamentMatchError('REVIEW_NAME_CONFLICT');
    }
    if (partyKey(row.party) !== partyKey(member.party)) throw new ReviewedParliamentMatchError('REVIEW_PARTY_CONFLICT');
    if (matches.has(key) || reviewedIds.has(member.id) || exactClaims.has(member.id) || exactRows.has(key)) {
      throw new ReviewedParliamentMatchError('REVIEW_DUPLICATE_CLAIM');
    }
    matches.set(key, { member, entry });
    reviewedIds.add(member.id);
  }
  return matches;
}
