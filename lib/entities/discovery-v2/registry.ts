/**
 * Builds the discovery v2 registry from admitted Milestone 2 records: members of Parliament,
 * Cabinet offices with portfolios, the Police office facts and institution heads.
 *
 * A Cabinet member joins their member record only through the roster authority key, never by
 * name alone. Office phrases ("minister of finance", "the finance minister") let a mention that
 * names only the office resolve to its holder on the record date. Party keys are generic context;
 * portfolio and institution phrases are specific.
 */
import { assertReviewedOfficeTerms, describeTermOffice, OfficeTermError, type ReviewedOfficeTerms } from '../connectors/reviewed-office-terms';
import type { KnownOffice, KnownPerson, OfficeTerm, Registry } from './resolve';

export const PARTY_KEYS: Readonly<Record<string, string>> = {
  'African National Congress (ANC)': 'anc', 'Democratic Alliance (DA)': 'da', 'Economic Freedom Fighters (EFF)': 'eff',
  'Umkhonto Wesizwe': 'mk-party', 'Patriotic Alliance (PA)': 'patriotic-alliance', ActionSA: 'actionsa',
  'Inkatha Freedom Party (IFP)': 'ifp',
};

export type RegistryInput = Readonly<{
  members: readonly Readonly<{ authorityKey: string; officialName: string; rosterName: string; party: string }>[];
  cabinet: readonly Readonly<{ name: string; office: string | null; portfolio: string | null; personKey: string | null }>[];
  /**
   * Day each office record was verified. A term with no start date counts only from that day, so an
   * older article never gets today's holder (an acting minister is not read back into a predecessor's term).
   */
  policeVerifiedOn: string;
  /** Capture day of the Cabinet directory: it states who holds each office now, not since when. */
  cabinetCapturedOn: string;
  reviewedTerms?: ReviewedOfficeTerms;
  headsVerifiedOn: string;
  police: readonly Readonly<{ personName: string; office: string; status: 'substantive' | 'acting' | 'suspended';
    effectiveDate: string | null; departureDate: string | null; personKey: string | null }>[];
  heads: readonly Readonly<{ body: string; bodyName: string; personName: string; headTitle: string;
    status: 'substantive' | 'acting'; verifiedOn?: string; reviewUntil?: string; effectiveDate: string | null; departureDate: string | null }>[];
}>;

const slug = (value: string) => value.toLowerCase().normalize('NFKD').replace(/\p{M}/gu, '').replace(/[^a-z0-9]+/gu, '-').replace(/^-|-$/gu, '');
const lower = (value: string) => value.toLowerCase().replace(/\s+/gu, ' ').trim();

type Draft = { id: string; name: string; aliases: Set<string>; context: Set<string>; offices: OfficeTerm[] };

function addReviewedTerms(
  terms: ReviewedOfficeTerms,
  people: ReadonlyMap<string, Draft>,
  person: (id: string, name: string) => Draft,
  addOffice: (key: string, phrases: readonly string[]) => void,
) {
  for (const term of terms) {
    const { id, name } = term.person;
    const existing = people.get(id);
    if ((!existing && !id.startsWith('office-person:'))
      || (existing && ![existing.name, ...existing.aliases].includes(name))) {
      throw new OfficeTermError('UNBOUND_OFFICE_TERM_PERSON');
    }
    const draft = existing ?? person(id, name);
    const { key, phrases } = describeTermOffice(term.office);
    addOffice(key, phrases);
    for (const phrase of phrases) draft.context.add(lower(phrase));
    // Once an office and status are dated for this identity, the same undated observation cannot
    // widen those boundaries or bring an ended term back.
    draft.offices = draft.offices.filter(previous => previous.source === 'reviewed-notice'
      || previous.office !== key || previous.status !== term.status);
    draft.offices.push({ office: key, status: term.status, from: term.from, to: term.to, source: 'reviewed-notice' });
  }
}

type RegisterEntry = RegistryInput['members' | 'cabinet' | 'police' | 'heads'][number];

function headWindow(head: RegistryInput['heads'][number], fallback: string) {
  const verified = head.verifiedOn ?? fallback;
  if (!!head.verifiedOn !== !!head.reviewUntil || (!head.verifiedOn && (head.effectiveDate || head.departureDate))
    || (head.reviewUntil && head.reviewUntil < verified) || (head.effectiveDate && head.effectiveDate > verified)
    || (head.departureDate && head.departureDate <= verified)) throw new OfficeTermError('INVALID_OFFICE_TERM_REVIEW');
  // Resolver directory windows include the last day. Departure is exclusive.
  let to = head.reviewUntil ?? null;
  if (head.departureDate && to && head.departureDate <= to) {
    to = new Date(Date.parse(head.departureDate) - 86400000).toISOString().slice(0, 10);
  }
  return { from: head.effectiveDate ?? verified, to };
}

// Report each source binding before the draft map coalesces duplicate IDs.
export function buildRegistry(input: RegistryInput, bind?: (entry: RegisterEntry, key: string) => void): Registry {
  if (input.reviewedTerms) assertReviewedOfficeTerms(input.reviewedTerms);
  const people = new Map<string, Draft>();
  const offices = new Map<string, Set<string>>();
  const addOffice = (key: string, phrases: readonly string[]) => {
    const set = offices.get(key) ?? new Set<string>();
    for (const phrase of phrases) set.add(lower(phrase));
    offices.set(key, set);
  };
  const person = (id: string, name: string) => {
    const existing = people.get(id);
    if (existing) return existing;
    const draft: Draft = { id, name, aliases: new Set(), context: new Set(), offices: [] };
    people.set(id, draft);
    return draft;
  };

  for (const member of input.members) {
    const draft = person(`mp:${member.authorityKey}`, member.officialName);
    bind?.(member, draft.id);
    if (member.rosterName !== member.officialName) draft.aliases.add(member.rosterName);
    const party = PARTY_KEYS[member.party];
    if (party) draft.context.add(party);
    draft.context.add('mp');
  }

  for (const entry of input.cabinet) {
    if (!entry.office) continue;
    const memberId = entry.personKey ? `mp:${entry.personKey}` : null;
    const draft = memberId && people.has(memberId) ? people.get(memberId)! : person(`cabinet:${slug(entry.name)}`, entry.name);
    bind?.(entry, draft.id);
    if (draft.name !== entry.name) draft.aliases.add(entry.name);
    const term = (office: string): OfficeTerm => ({ office, status: 'substantive', from: input.cabinetCapturedOn, to: null });
    if (entry.office === 'president' || entry.office === 'deputy_president') {
      const key = entry.office === 'president' ? 'president-of-south-africa' : 'deputy-president-of-south-africa';
      // "the President" alone is not specific enough in a corpus with foreign news; only the full office names it.
      addOffice(key, entry.office === 'president' ? ['president of south africa', 'president of the republic']
        : ['deputy president of south africa', 'deputy president of the republic']);
      draft.offices.push(term(key));
      draft.context.add(entry.office === 'president' ? 'president of south africa' : 'deputy president');
      continue;
    }
    if (!entry.portfolio) continue;
    const portfolio = lower(entry.portfolio);
    const deputy = entry.office === 'deputy_minister';
    const key = `${deputy ? 'deputy-minister' : 'minister'}-of-${slug(portfolio)}`;
    const title = deputy ? 'deputy minister' : 'minister';
    addOffice(key, [`${title} of ${portfolio}`, `${title} for ${portfolio}`, `${portfolio} ${title}`]);
    draft.offices.push(term(key));
    draft.context.add(`${title} of ${portfolio}`);
    draft.context.add(`${portfolio} ${title}`);
  }

  // The founder-verified Police facts govern that office: they replace any directory term for it.
  for (const draft of people.values()) draft.offices = draft.offices.filter(term => !(input.police.length && term.office === 'minister-of-police'));
  for (const fact of input.police) {
    if (fact.effectiveDate || fact.departureDate) throw new OfficeTermError('INVALID_OFFICE_TERM_REVIEW');
    const memberId = fact.personKey ? `mp:${fact.personKey}` : null;
    // Without an authority key, join only a person with the same name whom the Cabinet directory
    // lists in this same office: two official records of one office, not a match on name alone.
    const sameOffice = input.cabinet.some(entry => entry.name === fact.personName && entry.office === 'minister' && entry.portfolio?.toLowerCase() === 'police');
    const cabinetId = sameOffice ? `cabinet:${slug(fact.personName)}` : null;
    const draft = (memberId && people.get(memberId)) || (cabinetId && people.get(cabinetId)) || person(`office:${slug(fact.personName)}`, fact.personName);
    bind?.(fact, draft.id);
    addOffice('minister-of-police', ['minister of police', 'police minister']);
    draft.offices.push({ office: 'minister-of-police', status: fact.status, from: input.policeVerifiedOn, to: null });
    draft.context.add('police minister');
    draft.context.add('minister of police');
  }

  for (const head of input.heads) {
    const draft = person(`head:${head.body}:${slug(head.personName)}`, head.personName);
    bind?.(head, draft.id);
    const key = `head-of-${head.body}`;
    const bodyName = lower(head.bodyName);
    const title = lower(head.headTitle);
    addOffice(key, [`${title} of the ${bodyName}`, `${title} of ${bodyName}`, `${head.body} ${title}`]);
    draft.offices.push({ office: key, status: head.status, ...headWindow(head, input.headsVerifiedOn) });
    draft.context.add(head.body);
    draft.context.add(`${head.body} ${title}`);
  }

  addReviewedTerms(input.reviewedTerms ?? [], people, person, addOffice);

  const knownOffices: KnownOffice[] = [...offices].map(([key, phrases]) => ({ key, phrases: [...phrases] }));
  const knownPeople: KnownPerson[] = [...people.values()].map(draft => ({
    id: draft.id, name: draft.name, aliases: [...draft.aliases], context: [...draft.context], offices: draft.offices,
  }));
  return { people: knownPeople, offices: knownOffices };
}
