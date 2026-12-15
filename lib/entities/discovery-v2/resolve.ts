/**
 * Discovery v2 context resolver (design section 9).
 *
 * Resolves an extracted person mention against known identities using the name, aliases and
 * context from the same record: role words, bodies, parties, places and the record date. It
 * never resolves on a given name alone, never picks between same-surname people without
 * distinguishing context, and never resolves a protected witness label. Ambiguous stays
 * ambiguous. A full name with no match becomes a new candidate, not a guess.
 */
import { extractMentions, type ExtractedMention } from './extract';

export const RESOLVER_VERSION = 'entity-resolver-v2.0';

export type OfficeTerm = Readonly<{
  /** Office key, e.g. "minister-of-police". */
  office: string;
  status: 'substantive' | 'acting' | 'suspended';
  from: string | null;
  to: string | null;
  /** Reviewed notice terms use an exclusive end day. */
  source?: 'reviewed-notice';
}>;

export type KnownPerson = Readonly<{
  id: string;
  name: string;
  aliases?: readonly string[];
  /**
   * Lower-case words, organisation keys or phrases that place this person, e.g. "empd", "gauteng",
   * "first deputy president". Generic words count only as role evidence on the mention itself.
   */
  context: readonly string[];
  offices?: readonly OfficeTerm[];
}>;

export type KnownOffice = Readonly<{
  key: string;
  /** Lower-case phrases that name the office without a person, e.g. "the police minister". */
  phrases: readonly string[];
}>;

export type Registry = Readonly<{ people: readonly KnownPerson[]; offices: readonly KnownOffice[] }>;

export type Resolution =
  | Readonly<{ level: 'resolved'; personId: string; reasons: readonly string[] }>
  | Readonly<{ level: 'ambiguous'; candidates: readonly string[]; reasons: readonly string[] }>
  | Readonly<{ level: 'unresolved'; reasons: readonly string[] }>
  | Readonly<{ level: 'new_candidate'; name: string; reasons: readonly string[] }>
  | Readonly<{ level: 'never_resolved'; reasons: readonly string[] }>
  | Readonly<{ level: 'not_a_person'; reasons: readonly string[] }>;

export type RecordContext = Readonly<{ text: string; date: string }>;

const fold = (value: string) => value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
  .replace(/[‐‑–—]/gu, '-').replace(/\s+/gu, ' ').trim();
/** "Vusimuzi 'Cat' Matlala" → "vusimuzi matlala": a quoted nickname is an alias, not part of the name. */
const withoutNickname = (value: string) => fold(value.replace(/['‘’][^'‘’\s]+(?: [^'‘’\s]+)?['‘’]/gu, ' '));
const surnameOf = (name: string) => withoutNickname(name).split(' ').at(-1)!;

function nameKeys(person: KnownPerson) {
  return new Set([person.name, ...(person.aliases ?? [])].map(withoutNickname));
}

/** Context words available to a mention: its own role evidence plus every word and body key in the record. */
function recordContext(record: RecordContext, mention: ExtractedMention, found: readonly ExtractedMention[]) {
  const words = new Set(fold(record.text).split(/[^\p{L}\p{N}-]+/u).filter(Boolean));
  for (const other of found) if (other.organisationKey) words.add(other.organisationKey);
  const roles = new Set<string>();
  for (const role of mention.roleEvidence) {
    roles.add(role);
    for (const word of role.split(/[ -]/u)) roles.add(word);
  }
  return { words, roles, folded: fold(record.text) };
}

/** Full names written out elsewhere in the same record, keyed by surname. */
type Coreference = ReadonlyMap<string, ReadonlySet<string>>;
function fullNamesBySurname(found: readonly ExtractedMention[]): Coreference {
  const map = new Map<string, Set<string>>();
  for (const other of found) {
    if (other.kind !== 'person') continue;
    const key = withoutNickname(other.name);
    if (!key.includes(' ')) continue;
    const surname = key.split(' ').at(-1)!;
    map.set(surname, (map.get(surname) ?? new Set()).add(key));
  }
  return map;
}

function holdsOn(term: OfficeTerm, date: string) {
  return (!term.from || term.from <= date) && (!term.to || (term.source === 'reviewed-notice' ? date < term.to : date <= term.to));
}

/**
 * Context words too common to tell people apart on their own: party keys, legislature words and
 * generic office words. They count only as role evidence attached to the mention itself
 * ("Minister Ramokgopa"), never because they appear somewhere else in the record.
 */
export const GENERIC_CONTEXT = new Set(['anc', 'da', 'eff', 'mk-party', 'patriotic-alliance', 'actionsa', 'ifp',
  'mp', 'mps', 'parliament', 'minister', 'deputy', 'president', 'member', 'party', 'leader', 'former', 'police',
  'acting', 'mayor', 'mec', 'commissioner', 'chairperson', 'judge', 'justice', 'dr', 'advocate', 'first']);

function contextScore(person: KnownPerson, words: ReadonlySet<string>, roles: ReadonlySet<string>, folded: string) {
  return person.context.filter(word => (word.includes(' ') ? folded.includes(word)
    : roles.has(word) || (words.has(word) && !GENERIC_CONTEXT.has(word)))).length;
}

export type OfficeMention = Readonly<{ start: number; end: number; office: string; resolution: Resolution }>;

function officeHolder(registry: Registry, office: string, date: string): Resolution {
  const holders = registry.people.flatMap(person => (person.offices ?? [])
    .filter(term => term.office === office && holdsOn(term, date))
    .map(term => ({ person, term })));
  const datedExercising = holders.filter(({ term }) => term.source === 'reviewed-notice' && term.status !== 'suspended');
  const suspended = new Set(holders.filter(({ term }) => term.status === 'suspended').map(({ person }) => person.id));
  // A dated suspension can coexist with an acting holder known only from a later verification.
  const exercising = datedExercising.length ? datedExercising : holders.filter(({ person, term }) =>
    !suspended.has(person.id) && (term.status === 'acting' || (term.status === 'substantive' && !suspended.size)));
  if (exercising.length === 1) {
    return { level: 'resolved', personId: exercising[0].person.id, reasons: ['OFFICE_HOLDER_ON_DATE', exercising[0].term.status.toUpperCase()] };
  }
  if (exercising.length > 1) return { level: 'ambiguous', candidates: exercising.map(({ person }) => person.id), reasons: ['OFFICE_SHARED_ON_DATE'] };
  return { level: 'unresolved', reasons: ['NO_OFFICE_HOLDER_ON_DATE'] };
}

function isJuniorRoleSuffix(text: string, offset: number, office: string) {
  return !office.startsWith('deputy-') && /\b(?:deputy|vice)[\s-]+$/u.test(text.slice(Math.max(0, offset - 24), offset));
}

function titledPerson(registry: Registry, personId: string, office: string, date: string): Resolution {
  const person = registry.people.find(candidate => candidate.id === personId);
  // A title identifies even a suspended minister. It cannot extend a verified term.
  if (person?.offices?.some(term => term.office === office && holdsOn(term, date))) {
    return { level: 'resolved', personId, reasons: ['OFFICE_TITLES_NAMED_PERSON'] };
  }
  return { level: 'ambiguous', candidates: [personId], reasons: ['NAMED_PERSON_OFFICE_CONFLICT'] };
}

/** Longest office phrase wins. Only an immediately following resolved name
 * overrides the normal choice of the person exercising the office. */
export function resolveOfficePhrases(registry: Registry, record: RecordContext): OfficeMention[] {
  const text = record.text.toLowerCase();
  const hits: { start: number; end: number; office: string }[] = [];
  for (const office of registry.offices) {
    for (const phrase of office.phrases) {
      let from = text.indexOf(phrase);
      while (from >= 0) {
        const end = from + phrase.length;
        const bounded = !/[\p{L}\p{N}]/u.test(text[from - 1] ?? ' ') && !/[\p{L}\p{N}]/u.test(text[end] ?? ' ');
        if (bounded && !isJuniorRoleSuffix(text, from, office.key)) hits.push({ start: from, end, office: office.key });
        from = text.indexOf(phrase, from + 1);
      }
    }
  }
  hits.sort((x, y) => x.start - y.start || (y.end - y.start) - (x.end - x.start));
  const kept: typeof hits = [];
  for (const hit of hits) {
    if (kept.some(other => hit.start < other.end && hit.end > other.start)) continue;
    kept.push(hit);
  }
  return resolveTitles(kept, registry, record);
}

function resolveTitles(kept: Omit<OfficeMention, 'resolution'>[], registry: Registry, record: RecordContext): OfficeMention[] {
  if (!kept.length) return [];
  const found = extractMentions(record.text);
  const names = new Map(found.filter(m => m.kind === 'person').map(m => [m.start, m]));
  return kept.map(hit => {
    const gap = record.text.slice(hit.end).match(/^\s+/u)?.[0];
    const name = gap && names.get(hit.end + gap.length);
    const named = name ? resolveMention(name, record, registry, found) : null;
    const resolution = named?.level === 'resolved'
      ? titledPerson(registry, named.personId, hit.office, record.date)
      : officeHolder(registry, hit.office, record.date);
    return { ...hit, resolution };
  });
}

export function resolveMention(mention: ExtractedMention, record: RecordContext, registry: Registry,
  found: readonly ExtractedMention[] = extractMentions(record.text)): Resolution {
  if (mention.kind === 'protected_witness') return { level: 'never_resolved', reasons: ['PROTECTED_WITNESS_LABEL'] };
  if (mention.kind !== 'person') return { level: 'not_a_person', reasons: [mention.kind.toUpperCase()] };

  const key = withoutNickname(mention.name);
  const tokens = key.split(' ');
  const { words, roles, folded } = recordContext(record, mention, found);

  if (tokens.length >= 2) {
    const exact = registry.people.filter(person => nameKeys(person).has(key));
    if (exact.length === 1) return { level: 'resolved', personId: exact[0].id, reasons: ['NAME_OR_ALIAS_EXACT'] };
    if (exact.length > 1) return pickByContext(exact, { words, roles, folded }, ['NAME_SHARED']);
    return { level: 'new_candidate', name: mention.name, reasons: ['FULL_NAME_NOT_KNOWN'] };
  }

  // One token. The same record decides first: a surname written out in full elsewhere in the record
  // belongs to that person, and only that person, even when the register does not know them.
  const written = fullNamesBySurname(found).get(key);
  if (written?.size) {
    const known = [...written].map(full => registry.people.filter(person => nameKeys(person).has(full)));
    if (written.size === 1 && known[0].length === 1) {
      return { level: 'resolved', personId: known[0][0].id, reasons: ['SURNAME_ONLY', 'SAME_RECORD_FULL_NAME'] };
    }
    if (written.size === 1 && known[0].length === 0) return { level: 'unresolved', reasons: ['SURNAME_ONLY', 'SAME_RECORD_UNKNOWN_FULL_NAME'] };
    return { level: 'unresolved', reasons: ['SURNAME_ONLY', 'SAME_RECORD_SEVERAL_FULL_NAMES'] };
  }
  // A given name alone never resolves (golden A15, A17).
  const bySurname = registry.people.filter(person => surnameOf(person.name) === key
    || (person.aliases ?? []).some(alias => withoutNickname(alias) === key));
  if (!bySurname.length) return { level: 'unresolved', reasons: ['SINGLE_TOKEN_NOT_A_KNOWN_SURNAME'] };
  return pickByContext(bySurname, { words, roles, folded }, ['SURNAME_ONLY'], true);
}

type Context = Readonly<{ words: ReadonlySet<string>; roles: ReadonlySet<string>; folded: string }>;
function pickByContext(candidates: readonly KnownPerson[], context: Context, reasons: string[], surnameOnly = false): Resolution {
  const scored = candidates.map(person => ({ person, score: contextScore(person, context.words, context.roles, context.folded) }))
    .sort((a, b) => b.score - a.score);
  const [best, next] = scored;
  if (best.score > 0 && (!next || best.score > next.score)) {
    return { level: 'resolved', personId: best.person.id, reasons: [...reasons, 'CONTEXT_DISTINGUISHES'] };
  }
  if (surnameOnly && scored.length === 1 && best.score > 0) {
    return { level: 'resolved', personId: best.person.id, reasons: [...reasons, 'CONTEXT_CONFIRMS'] };
  }
  // A surname with no supporting context stays unresolved even when only one person carries it.
  if (best.score === 0) return { level: 'unresolved', reasons: [...reasons, 'NO_DISTINGUISHING_CONTEXT'] };
  return { level: 'ambiguous', candidates: scored.filter(row => row.score === best.score).map(row => row.person.id), reasons: [...reasons, 'CONTEXT_TIED'] };
}

/** Extracts and resolves every mention in a record. */
export function resolveRecord(record: RecordContext, registry: Registry) {
  const found = extractMentions(record.text);
  return found.map(mention => ({ mention, resolution: resolveMention(mention, record, registry, found) }));
}
