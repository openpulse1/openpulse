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
export function reconcileParliamentRoster(input: unknown, directory: ParliamentDirectoryMember[]) {
  const roster = parliamentRoster.parse(input);
  const seenRows = new Set(roster.map(row => `${row.house}:${row.row}`));
  if (seenRows.size !== roster.length || new Set(directory.map(member => member.id)).size !== directory.length) {
    throw new Error('PARLIAMENT_RECONCILIATION_DUPLICATE_KEY');
  }
  const byName = Map.groupBy(directory, member => parliamentNameKey(member.full_name));
  const comparisons = roster.map(row => ({ row, candidates: byName.get(parliamentNameKey(row.name)) ?? [] }));
  const claims = comparisons.flatMap(({ row, candidates }) =>
    candidates.filter(member => partyKey(member.party) === partyKey(row.party)));
  const contested = Map.groupBy(claims, member => member.id);
  const matched = [];
  const unmatched = [];
  for (const { row, candidates } of comparisons) {
    const member = candidates[0];
    const reason = candidates.length === 0 ? 'NO_EXACT_FULL_NAME'
      : candidates.length > 1 || parliamentNameKey(row.name).split(' ').length < 2 ? 'AMBIGUOUS_NAME'
        : partyKey(member.party) !== partyKey(row.party) ? 'PARTY_CONFLICT'
          : contested.get(member.id)!.length !== 1 ? 'MULTIPLE_ROSTER_CLAIMS' : null;
    if (reason) {
      unmatched.push({ roster: row, reason, candidates: candidates.length
        ? candidates.map(memberSummary) : variantHints(row, directory) });
    } else {
      matched.push({ roster: row, directory: memberSummary(member), nameVariant: row.name !== member.full_name });
    }
  }
  const matchedIds = new Set(matched.map(row => row.directory.authorityId));
  return { matched, unmatched, directoryOnly: directory.map(memberSummary).filter(member => !matchedIds.has(member.authorityId)) };
}
