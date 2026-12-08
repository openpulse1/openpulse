/**
 * Discovery v2 extraction (design section 9).
 *
 * Finds candidate mentions with exact character spans and classifies each surface before any
 * identity is considered. Titles and honorifics are stripped from the name and kept as role
 * evidence. Geography, party, body and event surfaces never become people. Known false surfaces
 * (photo credits, protected witness labels, "March" the month) are recorded as such so each one
 * can carry a regression test. Capitalisation alone never establishes an identity.
 */

export const EXTRACTION_VERSION = 'entity-extraction-v2.3';

export type SurfaceKind =
  | 'person' | 'organisation' | 'place' | 'event'
  | 'protected_witness' | 'photo_credit' | 'common_word';

export type ExtractedMention = Readonly<{
  start: number;
  end: number;
  /** The surface exactly as written in the record. */
  surface: string;
  /** Normalised name: titles removed, possessive dropped, whitespace collapsed. */
  name: string;
  kind: SurfaceKind;
  /** Titles and role words found immediately before the name, lower case. */
  roleEvidence: readonly string[];
  /** Organisation key when the surface is a known body, party or abbreviation. */
  organisationKey?: string;
}>;

/** Honorifics and ranks: removed from the name, kept as evidence. Longest first. */
const TITLES = [
  'lieutenant-general', 'lieutenant general', 'lt-gen', 'lt gen', 'major-general', 'major general',
  'maj-gen', 'brigadier', 'general', 'colonel', 'captain', 'advocate', 'adv', 'doctor', 'dr', 'prof',
  'professor', 'mr', 'mrs', 'ms', 'hon', 'rev', 'judge', 'justice', 'commissioner', 'minister',
  'deputy minister', 'acting minister', 'deputy president', 'president', 'premier', 'mec', 'mayor',
  'executive mayor', 'deputy mayor', 'speaker', 'chairperson', 'councillor', 'cllr',
].sort((a, b) => b.length - a.length);

/** Office titles that can sit inside a run after portfolio words; never given names or surnames. */
const INNER_OFFICE_TITLES = ['deputy minister', 'acting minister', 'minister', 'deputy president', 'premier', 'mec',
  'executive mayor', 'deputy mayor', 'mayor', 'national commissioner', 'commissioner', 'chairperson', 'speaker',
].sort((a, b) => b.split(' ').length - a.split(' ').length);

/** Capitalised words that lead a name run as role or portfolio wording, never as the name. */
const ROLE_LEAD_WORDS = new Set(['acting', 'former', 'deputy', 'national', 'provincial', 'police', 'chief',
  'executive', 'head', 'senior', 'retired', 'late', 'the', 'then', 'sport', 'arts', 'and', 'culture', 'finance',
  'justice', 'health', 'home', 'affairs', 'public', 'enterprises', 'evidence', 'leader', 'party', 'secretary',
  'treasurer', 'spokesperson', 'chair', 'host', 'businessman', 'businesswoman', 'lawyer', 'attorney', 'mec',
  'minister', 'mayor', 'president', 'premier', 'speaker', 'commissioner', 'chairperson', 'presidency', 'disabilities',
  'parliamentary', 'whip']);

/** Function words that start sentences and captions; stripped before a name. */
const LEADING_FUNCTION_WORDS = new Set(['in', 'on', 'at', 'a', 'an', 'but', 'and', 'when', 'after', 'before',
  'while', 'as', 'if', 'for', 'from', 'by', 'with', 'photo', 'picture', 'image', 'source', 'credit', 'this',
  'that', 'his', 'her', 'their', 'its', 'our', 'meanwhile', 'however', 'earlier', 'later']);

/** Suffixes that are titles, not part of a name. */
const NAME_SUFFIXES = new Set(['SC', 'MP', 'MPL']);

/**
 * Organisations, parties and bodies by key. Surfaces match case-insensitively for the
 * abbreviations listed, because reporting writes "Idac", "Saps" and "NPA" interchangeably.
 */
export const ORGANISATION_SURFACES: Readonly<Record<string, readonly string[]>> = {
  idac: ['Investigating Directorate Against Corruption', 'IDAC'],
  npa: ['National Prosecuting Authority', 'NPA'],
  saps: ['South African Police Service', 'SAPS'],
  empd: ['Ekurhuleni Metropolitan Police Department', 'Ekurhuleni Metro Police Department', 'EMPD'],
  iec: ['Electoral Commission of South Africa', 'Electoral Commission', 'IEC'],
  'mk-party': ['uMkhonto weSizwe (MK) Party', 'uMkhonto weSizwe Party', 'uMkhonto weSizwe party', 'MK Party', 'MKP'],
  // The historical armed wing is a separate organisation; the longer party surfaces match first.
  'mk-armed-wing': ['uMkhonto weSizwe', 'uMkhonto we Sizwe'],
  'patriotic-alliance': ['Patriotic Alliance'],
  anc: ['African National Congress', 'ANC'],
  eff: ['Economic Freedom Fighters', 'EFF'],
  da: ['Democratic Alliance'],
  actionsa: ['ActionSA'],
  'madlanga-commission': ['Madlanga Commission'],
  'march-and-march': ['March and March'],
  'afrika-mayibuye-movement': ['Afrika Mayibuye Movement'],
  'crime-intelligence': ['Crime Intelligence'],
  bosasa: ['Bosasa'],
  'tembisa-hospital': ['Tembisa Hospital'],
};

/** Abbreviations that are ambiguous on their own and need an expansion in the same record. */
const CONTEXT_ONLY_ABBREVIATIONS: Readonly<Record<string, string>> = { PA: 'patriotic-alliance', DA: 'da' };

/** The historical armed wing is not the party (golden case D4). */
const ARMED_WING = 'umkhonto wesizwe';

export const PLACES = new Set([
  'south africa', 'gauteng', 'kwazulu-natal', 'western cape', 'eastern cape', 'northern cape',
  'free state', 'limpopo', 'mpumalanga', 'north west', 'north-west', 'johannesburg', 'pretoria',
  'tshwane', 'city of tshwane', 'ekurhuleni', 'cape town', 'durban', 'ethekwini', 'tembisa', 'soweto',
  'sandton', 'polokwane', 'bloemfontein', 'gqeberha', 'pietermaritzburg', 'parliament',
]);

/** Words that are capitalised by position, not because they name anyone. */
const COMMON_WORDS = new Set(['we', 'it', 'he', 'she', 'they', 'you', 'i', 'i\'m', 'i’m', 'there', 'these', 'those',
  'what', 'which', 'who', 'where', 'why', 'how', 'let', 'no', 'yes', 'also', 'join', 'click', 'more', 'be', 'to', 'so',
  'all', 'today', 'yesterday', 'tomorrow', 'during', 'according', 'issued', 'etc', 'ladies', 'gentlemen', 'residents',
  'women', 'men', 'citizens', 'government', 'department', 'city', 'office', 'court', 'state', 'ministers', 'constitution',
  'commission', 'parliament', 'police', 'read', 'watch', 'listen', 'subscribe', 'follow', 'share', 'advertisement',
  'not', 'now', 'then', 'here', 'just', 'only', 'some', 'many', 'most', 'every', 'each', 'other', 'another', 'one',
  'two', 'three', 'first', 'second', 'last', 'next', 'new', 'old', 'our', 'my', 'your', 'us', 'them', 'him', 'her',
  'despite', 'although', 'because', 'since', 'until', 'though', 'whether', 'unless', 'instead', 'still', 'even',
  'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday', 'nationwide', 'overall', 'please']);

/** Nationalities and demonyms describe people; they do not name one. */
const DEMONYM_WORDS = new Set(['african', 'american', 'british', 'chinese', 'russian', 'zimbabwean', 'nigerian',
  'kenyan', 'european', 'asian', 'indian', 'israeli', 'palestinian', 'iranian', 'ukrainian', 'australian', 'german',
  'french', 'mozambican', 'congolese', 'basotho', 'swazi', 'batswana']);
function isDemonym(lower: string) {
  const word = lower.replace(/^(?:south|north|west|east) /u, '').replace(/s$/u, '');
  return DEMONYM_WORDS.has(word) || DEMONYM_WORDS.has(lower);
}

/** A last word that marks a body, event, document or facility rather than a person. */
const BODY_SUFFIXES = new Set(['centre', 'center', 'department', 'court', 'commission', 'council', 'municipality',
  'party', 'hospital', 'university', 'college', 'school', 'service', 'services', 'agency', 'authority', 'fund', 'bank',
  'group', 'holdings', 'ltd', 'limited', 'company', 'association', 'union', 'foundation', 'institute', 'board',
  'committee', 'ministry', 'office', 'expo', 'channel', 'paper', 'act', 'bill', 'programme', 'program', 'project',
  'forum', 'summit', 'conference', 'awards', 'festival', 'cup', 'league', 'club', 'stadium', 'airport', 'mall',
  'station', 'news', 'times', 'post', 'media', 'network', 'trust', 'movement', 'alliance', 'congress', 'front',
  'organisation', 'organization', 'directorate', 'unit', 'force', 'parliament', 'assembly', 'cabinet', 'treasury',
  'reserve', 'exchange', 'index', 'report', 'plan', 'strategy', 'framework', 'policy', 'charter', 'day', 'week',
  'month', 'year', 'season', 'series', 'show', 'africa', 'con', 'police', 'prison', 'church', 'mine', 'mines',
  'energy', 'airways', 'airlines', 'motors', 'pharmacy', 'store', 'stores', 'market', 'restaurant', 'hotel']);
const PLACE_SUFFIXES = new Set(['road', 'street', 'avenue', 'drive', 'bridge', 'park', 'river', 'mountain', 'province',
  'district', 'region', 'ward', 'township', 'village', 'suburb', 'square', 'beach', 'bay', 'valley', 'island', 'county',
  'heights', 'estate', 'cape', 'state', 'states', 'kingdom', 'republic', 'east', 'west', 'north', 'south']);
const KNOWN_PLACES_EXTRA = new Set(['africa', 'australia', 'zimbabwe', 'iran', 'china', 'russia', 'ukraine', 'israel',
  'gaza', 'mozambique', 'botswana', 'namibia', 'lesotho', 'eswatini', 'nigeria', 'kenya', 'united states', 'america',
  'europe', 'joburg', 'jozi', 'nasrec', 'midrand', 'centurion', 'stellenbosch', 'kimberley', 'mahikeng', 'mbombela',
  'east london', 'port elizabeth', 'rustenburg', 'umhlanga', 'khayelitsha', 'mitchells plain', 'france', 'spain',
  'morocco', 'brazil', 'england', 'wales', 'scotland', 'ireland', 'japan', 'afghanistan', 'washington', 'london',
  'paris', 'germany', 'italy', 'portugal', 'canada', 'mexico', 'argentina', 'egypt', 'ethiopia', 'ghana', 'senegal',
  'angola', 'zambia', 'malawi', 'tanzania', 'uganda', 'rwanda', 'sudan', 'somalia', 'libya', 'tunisia', 'algeria',
  'india', 'pakistan', 'bangladesh', 'indonesia', 'turkey', 'syria', 'lebanon', 'iraq', 'saudi arabia', 'qatar',
  'dubai', 'netherlands', 'belgium', 'switzerland', 'sweden', 'norway', 'poland', 'greece', 'new zealand',
  'venezuela', 'cuba', 'korea', 'north korea', 'south korea', 'taiwan', 'vietnam', 'thailand', 'singapore',
  'msunduzi', 'mtubatuba', 'sa', 'rsa', 'uk', 'us', 'usa', 'eu', 'un']);

const MONTHS = new Set(['jan', 'feb', 'apr', 'jun', 'jul', 'aug', 'sep', 'sept', 'oct', 'nov', 'dec', 'january', 'february', 'march', 'april', 'may', 'june', 'july', 'august',
  'september', 'october', 'november', 'december']);

const EVENT_PATTERN = /^(?:LGE|NGE)\s?\d{4}$/u;
const EVENT_SCAN = /(?<![\p{L}\p{N}])(?:LGE|NGE)\s?\d{4}(?!\p{N})/gu;
const WITNESS_PATTERN = /\bWitness\s+[A-Z]{1,2}\b/gu;
/** Caption labels that introduce a photo credit; checked against the trimmed text before a name. */
const PHOTO_LABELS = ['photo:', 'photos:', 'picture:', 'pictures:', 'image:', 'images:', 'photo credit:', 'photo |', 'picture |'];
const CREDIT_LEADS = ['photo by ', 'photos by ', 'picture by ', 'pictures by ', 'image by ', 'images by ', 'photograph by '];

/**
 * True when a name sits inside a photo credit: after a caption label ("Photo:"), or anywhere in an
 * open "Photo by ..." credit, including after an agency ("Photo by Gallo Images/Frennie Shivambu").
 */
function isPhotoCredit(before: string) {
  const line = before.slice(before.lastIndexOf('\n') + 1).toLowerCase();
  const tail = line.slice(line.lastIndexOf('(') + 1).trimStart();
  const trimmed = line.trimEnd();
  if (PHOTO_LABELS.some(label => trimmed === label || tail.trimEnd() === label)) return true;
  return [line.trimStart(), tail].some(segment => CREDIT_LEADS.some(lead => segment.startsWith(lead)) && !segment.includes(')'));
}

const NAME_WORD = String.raw`\p{Lu}[\p{L}\p{M}'’\-]*`;
const PARTICLE = String.raw`(?:van|der|de|du|le|la|von|ka|wa)`;
const NAME_RUN = new RegExp(
  String.raw`(?<![\p{L}\p{M}])(?:${NAME_WORD}|'[\p{L}]+')(?:[ \t]+(?:${PARTICLE}|${NAME_WORD}|'[\p{L}]+'))*`, 'gu');

// Organisation joins admit internal apostrophes (People's) while leaving quote boundaries intact.
const ORGANISATION_WORD = String.raw`\p{Lu}[\p{L}\p{M}]*(?:['’\-][\p{L}\p{M}]+)*`;
const CAPITAL_RUN = new RegExp(
  String.raw`(?<![\p{L}\p{M}])${ORGANISATION_WORD}(?:[ \t]+${ORGANISATION_WORD})*`, 'gu');
const BODY_CONNECTOR = /^[ \t]+(?:(?:of|for)(?:[ \t]+the)?|and|on|the|de)[ \t]+$/u;
const PORTFOLIO_CONNECTOR = /\b(?:of|for)(?:[ \t]+the)?[ \t]+$/u;

type Span = { start: number; end: number };

function escape(value: string) { return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

function overlaps(spans: readonly Span[], start: number, end: number) {
  return spans.some(span => start < span.end && end > span.start);
}

function organisationMentions(text: string): ExtractedMention[] {
  const found: ExtractedMention[] = [];
  const taken: Span[] = [];
  const entries = Object.entries(ORGANISATION_SURFACES)
    .flatMap(([key, surfaces]) => surfaces.map(surface => ({ key, surface })))
    .sort((a, b) => b.surface.length - a.surface.length);
  for (const { key, surface } of entries) {
    const isAbbreviation = /^[A-Z]{2,6}$/u.test(surface);
    const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${escape(surface)}(?![\\p{L}\\p{N}])`, isAbbreviation ? 'giu' : 'gu');
    for (const match of text.matchAll(pattern)) {
      const start = match.index, end = start + match[0].length;
      if (overlaps(taken, start, end)) continue;
      // A lower-case common word is never an abbreviation ("npa" inside prose is unlikely but "eff" is not).
      if (isAbbreviation && match[0] === match[0].toLowerCase()) continue;
      taken.push({ start, end });
      found.push({ start, end, surface: match[0], name: ORGANISATION_SURFACES[key][0], kind: 'organisation',
        roleEvidence: [], organisationKey: key });
    }
  }
  for (const [abbreviation, key] of Object.entries(CONTEXT_ONLY_ABBREVIATIONS)) {
    const expanded = ORGANISATION_SURFACES[key][0];
    if (!text.includes(expanded)) continue;
    for (const match of text.matchAll(new RegExp(`(?<![\\p{L}\\p{N}.])${abbreviation}(?![\\p{L}\\p{N}.])`, 'gu'))) {
      const start = match.index, end = start + abbreviation.length;
      if (overlaps(taken, start, end)) continue;
      taken.push({ start, end });
      found.push({ start, end, surface: abbreviation, name: expanded, kind: 'organisation', roleEvidence: [], organisationKey: key });
    }
  }
  return found;
}

/** Title words directly before `start`, nearest last. Consumes "Lt-Gen", "Acting Police Minister" etc. */
function precedingTitles(text: string, start: number): { titles: string[]; from: number } {
  const titles: string[] = [];
  let cursor = start;
  for (;;) {
    const before = text.slice(Math.max(0, cursor - 40), cursor);
    const hit = TITLES.find(title => new RegExp(`(?:^|[\\s(,])${escape(title)}\\.?\\s+$`, 'iu').test(before));
    if (!hit) break;
    const match = before.match(new RegExp(`${escape(hit)}\\.?\\s+$`, 'iu'))!;
    titles.unshift(hit);
    cursor -= match[0].length;
  }
  return { titles, from: cursor };
}

function stripLeadingTitles(words: string[]): { words: string[]; titles: string[] } {
  const titles: string[] = [];
  let rest = words;
  for (;;) {
    const first = rest[0]?.toLowerCase().replace(/\.$/u, '');
    // A headline place run into a name ("…as rain batters Durban Mantashe says") is not part of it.
    if (rest.length > 1 && first && (ROLE_LEAD_WORDS.has(first) || LEADING_FUNCTION_WORDS.has(first) || COMMON_WORDS.has(first)
      || (PLACES.has(first) && rest.length > 1))) {
      if (ROLE_LEAD_WORDS.has(first)) titles.push(first);
      rest = rest.slice(1);
      continue;
    }
    const joined = rest.join(' ').toLowerCase();
    const hit = TITLES.find(t => joined === t || joined.startsWith(t + ' ') || joined.startsWith(t + '. '));
    if (!hit || rest.length <= hit.split(' ').length) break;
    titles.push(hit);
    rest = rest.slice(hit.split(' ').length);
  }
  // "Cooperative Governance Deputy Minister Namane Dickson Masemola": portfolio words before an
  // office title are role wording. Only office titles cut here; "Justice" and "General" are also names.
  const lower = rest.map(word => word.toLowerCase().replace(/\.$/u, ''));
  // A run that ends in the title ("The Cooperative Governance Minister") names an office, not a person.
  for (let i = lower.length - 1; i >= 1; i--) {
    const hit = INNER_OFFICE_TITLES.find(t => lower.slice(i, i + t.split(' ').length).join(' ') === t);
    if (!hit || i + hit.split(' ').length > lower.length) continue;
    titles.push(...lower.slice(0, i), hit);
    return { words: rest.slice(i + hit.split(' ').length), titles };
  }
  return { words: rest, titles };
}

function portfolioTitles(text: string, start: number) {
  const connector = text.slice(Math.max(0, start - 16), start).match(PORTFOLIO_CONNECTOR);
  return connector ? precedingTitles(text, start - connector[0].length).titles : [];
}

function bodyHead(run: RegExpMatchArray) {
  const words = [...run[0].matchAll(/[^ \t]+/gu)];
  // A preceding possessor stays outside an organisation with its own possessive name.
  const previousPossessor = words.filter(word => /[’']s$/u.test(word[0])).at(-2);
  const first = words.find(word => {
    const lower = word[0].toLowerCase();
    return word.index > (previousPossessor?.index ?? -1) && lower !== 'the' && !LEADING_FUNCTION_WORDS.has(lower);
  });
  if (!first) return null;
  const title = run[0].slice(first.index).toLowerCase().replace(/[ \t]+/gu, ' ');
  const last = words.at(-1)![0].toLowerCase();
  if (TITLES.some(role => title === role || title.startsWith(role + ' '))
    || (ROLE_LEAD_WORDS.has(last) && !BODY_SUFFIXES.has(last))
    || PLACES.has(title) || KNOWN_PLACES_EXTRA.has(title)) return null;
  return { start: run.index! + first.index, endsWithBody: BODY_SUFFIXES.has(last),
    isPortfolioWord: ROLE_LEAD_WORDS.has(title) };
}

function bodyTailEnd(run: RegExpMatchArray) {
  const firstRole = [...run[0].matchAll(/[^ \t]+/gu)].find(word => TITLES.includes(word[0].toLowerCase()));
  if (firstRole?.index === 0 && firstRole[0] !== run[0]) return run.index!;
  return run.index! + run[0].slice(0, firstRole?.index || run[0].length).trimEnd().length;
}

function connectedOrganisation(text: string, left: RegExpMatchArray, right: RegExpMatchArray,
  reserved: readonly ExtractedMention[]): ExtractedMention | null {
  const leftEnd = left.index! + left[0].length;
  const gap = text.slice(leftEnd, right.index);
  if (!BODY_CONNECTOR.test(gap)) return null;
  const head = bodyHead(left);
  if (!head || (head.isPortfolioWord && portfolioTitles(text, head.start).length)) return null;
  const { start, endsWithBody } = head;
  const end = bodyTailEnd(right);
  if (end === right.index) return null;
  const tail = text.slice(right.index, end);
  // A bare capitalised name after a conjunction can be a separate person.
  if (gap.trim() === 'and' && !BODY_SUFFIXES.has(tail.split(/[ \t]+/u).at(-1)!.toLowerCase())) return null;

  // A known prefix can extend to a larger surface. Other reserved mentions keep their own spans,
  // including complete known names with an existing organisation key.
  const prefix = reserved.find(mention => mention.kind === 'organisation' && mention.start === start && mention.end <= leftEnd);
  if ((!prefix && !endsWithBody) || reserved.some(mention => mention !== prefix && start < mention.end && end > mention.start)) return null;
  const surface = text.slice(start, end);
  return { start, end, surface, name: normaliseName(surface), kind: 'organisation', roleEvidence: [] };
}

function joinedOrganisationMentions(text: string, reserved: readonly ExtractedMention[]) {
  const runs = [...text.matchAll(CAPITAL_RUN)];
  const joined: ExtractedMention[] = [];
  for (let i = 1; i < runs.length; i++) {
    const mention = connectedOrganisation(text, runs[i - 1], runs[i], reserved);
    if (mention && !overlaps(joined, mention.start, mention.end)) joined.push(mention);
  }
  return joined;
}

function normaliseName(surface: string) {
  return surface
    .replace(/[’']s$/u, '')
    .replace(/\s+/gu, ' ')
    .trim();
}

function appearsLowerCase(text: string, word: string) {
  const lowered = word.toLowerCase();
  if (lowered === word) return false;
  return new RegExp(`(?<![\\p{L}])${escape(lowered)}(?![\\p{L}])`, 'u').test(text);
}

/** "PetroSA", "WhatsApp", "SAnews": internal capitals after a lower-case letter mark a brand or body. */
function isCamelBrand(word: string) {
  return (/\p{Ll}\p{Lu}/u.test(word) || /^\p{Lu}{2,}\p{Ll}{2,}/u.test(word)) && !/^(?:Mc|Mac|De|Van|La|Le|Du|O['’])\p{Lu}/u.test(word) && !/-\p{Lu}/u.test(word);
}

function classify(name: string, words: readonly string[], text: string, start: number): SurfaceKind | null {
  const lower = name.toLowerCase();
  const last = words.at(-1)!.toLowerCase().replace(/[’']s$/u, '');
  if (PLACES.has(lower) || KNOWN_PLACES_EXTRA.has(lower)) return 'place';
  if (isDemonym(lower)) return 'common_word';
  if (words.length === 1 && COMMON_WORDS.has(lower)) return 'common_word';
  if (words.length > 1 && words.every(word => /^[\p{Lu}\p{N}&$'’-]+$/u.test(word))) return null; // all-caps banner text
  if (BODY_SUFFIXES.has(last)) return 'organisation';
  if (PLACE_SUFFIXES.has(last) && words.length > 1) return 'place';
  if (words.some(isCamelBrand)) return 'organisation';
  // A single word that also appears in lower case in the same record is an ordinary word.
  if (words.length === 1 && appearsLowerCase(text, words[0])) return 'common_word';
  if (EVENT_PATTERN.test(name)) return 'event';
  if (words.length === 1 && (MONTHS.has(lower) || LEADING_FUNCTION_WORDS.has(lower) || ROLE_LEAD_WORDS.has(lower))) return 'common_word';
  if (lower === ARMED_WING || lower === 'umkhonto we sizwe') return 'organisation';
  if (isPhotoCredit(text.slice(Math.max(0, start - 60), start))) return 'photo_credit';
  if (words.every(word => /^\p{Lu}+$/u.test(word)) && words.length === 1) return null; // unknown acronym: not a person
  return 'person';
}

/** Extracts classified mentions with spans. Output is ordered by position and never overlaps. */
export function extractMentions(text: string): ExtractedMention[] {
  let mentions: ExtractedMention[] = [...organisationMentions(text)];
  let taken: Span[] = mentions.map(({ start, end }) => ({ start, end }));
  for (const match of text.matchAll(EVENT_SCAN)) {
    const start = match.index, end = start + match[0].length;
    if (overlaps(taken, start, end)) continue;
    taken.push({ start, end });
    mentions.push({ start, end, surface: match[0], name: match[0], kind: 'event', roleEvidence: [] });
  }
  for (const match of text.matchAll(WITNESS_PATTERN)) {
    const start = match.index, end = start + match[0].length;
    if (overlaps(taken, start, end)) continue;
    taken.push({ start, end });
    mentions.push({ start, end, surface: match[0], name: match[0], kind: 'protected_witness', roleEvidence: [] });
  }
  const joined = joinedOrganisationMentions(text, mentions);
  if (joined.length) {
    mentions = [...mentions.filter(mention => !overlaps(joined, mention.start, mention.end)), ...joined];
    taken = mentions.map(({ start, end }) => ({ start, end }));
  }
  const runs = [...text.matchAll(NAME_RUN)].flatMap(match => {
    // "Ekurhuleni's Tembisa" is two surfaces: split after an internal possessive.
    const parts: { index: number; text: string }[] = [];
    let offset = 0;
    for (const piece of match[0].split(/(?<=[’']s)[ \t]+/u)) {
      parts.push({ index: match.index + offset, text: piece });
      offset += piece.length;
      offset += match[0].slice(offset).match(/^[ \t]*/u)![0].length;
    }
    return parts;
  });
  for (const match of runs) {
    let start = match.index;
    let raw = match.text;
    // Trim trailing particles and title suffixes ("Sandile Khumalo SC").
    const originalWords = [...raw.matchAll(/[^ \t]+/gu)];
    let words = originalWords.map(word => word[0]);
    while (words.length && (/^(?:van|der|de|du|le|la|von|ka|wa)$/u.test(words.at(-1)!) || NAME_SUFFIXES.has(words.at(-1)!)
      || (words.length > 1 && /^\p{Lu}$/u.test(words.at(-1)!))
      || (words.length > 1 && /^\p{Lu}{3,}$/u.test(words.at(-1)!) && !/^\p{Lu}{2,}$/u.test(words[0])))) words.pop();
    if (!words.length) continue;
    const last = originalWords[words.length - 1];
    raw = raw.slice(0, last.index + last[0].length);
    // Cut the run where a known organisation or witness label begins inside it.
    const inner = taken.find(span => span.start > start && span.start < start + raw.length);
    if (inner) { raw = raw.slice(0, inner.start - start).trimEnd(); words = raw.split(/[ \t]+/u).filter(Boolean); }
    if (!words.length) continue;
    // A run that begins inside a taken span is skipped entirely.
    if (overlaps(taken, start, start + raw.length)) {
      const after = taken.filter(span => span.start <= start && span.end > start).map(span => span.end);
      if (!after.length) continue;
      const shift = Math.max(...after) - start;
      raw = raw.slice(shift).trimStart();
      start += match.text.length - match.text.slice(shift).trimStart().length;
      words = raw.split(/[ \t]+/u).filter(Boolean);
      if (!words.length || overlaps(taken, start, start + raw.length)) continue;
    }
    const stripped = stripLeadingTitles(words);
    if (!stripped.words.length) continue;
    const offset = [...raw.matchAll(/[^ \t]+/gu)][words.length - stripped.words.length].index;
    const nameStart = start + offset;
    const surface = raw.slice(offset);
    const name = normaliseName(surface);
    if (!name) continue;
    const kind = classify(name, stripped.words, text, start);
    if (!kind) continue;
    const before = precedingTitles(text, start);
    const end = nameStart + surface.length;
    taken.push({ start: nameStart, end });
    mentions.push({ start: nameStart, end, surface, name, kind,
      roleEvidence: [...before.titles, ...portfolioTitles(text, start), ...stripped.titles] });
  }
  return mentions.sort((a, b) => a.start - b.start);
}
