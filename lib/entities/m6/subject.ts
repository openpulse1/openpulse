import type { KnownPerson, Registry } from '../discovery-v2/resolve';

export function classify(question: string) {
  const rules = [
    ['relationship', /relationship|related to|connection between|linked to/i],
    ['promises', /promis|manifesto|pledge/i],
    ['parliament', /parliament|committee meeting|\bPMG\b|national assembly/i],
    ['testimony', /testimon|heard|testif|findings?|witness|commission report/i],
    ['results', /how many|percentage|results?|numbers?|how much/i],
    ['office', /office|role|appointed|councillor|minister|suspended|acting|director/i],
    ['definition', /^\s*what (is|was|are)\b/i],
    ['events', /happen|news|latest|up to|past year|changed|recent/i],
  ] as const;
  return rules.find(([, pattern]) => pattern.test(question))?.[0] ?? ('general' as const);
}
export type QuestionClass = ReturnType<typeof classify>;
export const normalize = (s: string) => s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
  .replace(/[^\p{L}\d]+/gu, ' ').trim();
export const contains = (text: string, term: string) => !!normalize(term) &&
  (' ' + normalize(text) + ' ').includes(' ' + normalize(term) + ' ');

export type Matter = { issuer: string; reference: string };
export function sameMatter(a: Matter, b: Matter) {
  const key = (v: string) => v.trim().toUpperCase();
  return !!key(a.issuer) && !!key(a.reference) && key(a.issuer) === key(b.issuer)
    && key(a.reference) === key(b.reference);
}

export function period(question: string, today: string) {
  const days = question.match(/\b(?:19|20)\d\d-\d\d-\d\d\b/g);
  if (days) return { from: days[0], to: days.at(-1)! };
  const years = question.match(/\b(?:19|20)\d\d\b/g);
  if (years) return { from: years[0] + '-01-01', to: years.at(-1) + '-12-31' };
  const date = new Date(today);
  if (/\b(past|last) (year|12 months)\b/i.test(question)) date.setUTCFullYear(date.getUTCFullYear()-1);
  else if (/\b(past|last) (week|7 days)\b/i.test(question)) date.setUTCDate(date.getUTCDate()-7);
  else return { from: null, to: today };
  return { from: date.toISOString().slice(0,10), to: today };
}

export type Topic = { name: string; kind: 'party'|'institution'|'place'|'matter'|'event'; aliases?: string[] };
const topics: Topic[] = [
  { name:'ANC', kind:'party', aliases:['African National Congress'] },
  { name:'EFF', kind:'party', aliases:['Economic Freedom Fighters'] },
  { name:'IDAC', kind:'institution', aliases:['Investigating Directorate Against Corruption'] },
  { name:'Madlanga Commission', kind:'matter', aliases:['Madlanga'] },
  { name:'March and March Movement', kind:'institution' },
  { name:'Parliament', kind:'institution' }, { name:'national election', kind:'event' },
  ...['Knysna','Gauteng','Limpopo','North West','Mpumalanga','Western Cape','Northern Cape','Eastern Cape',
    'KwaZulu-Natal','Free State'].map(name => ({ name, kind:'place' as const })),
];

function names(text: string, people: Registry['people']) {
  const hits: { start: number; end: number; person: KnownPerson }[] = [];
  const normalized = ' ' + normalize(text) + ' ';
  for (const person of people) {
    for (const label of [person.name, ...person.aliases ?? []]) {
      const term = normalize(label);
      if (!term.includes(' ')) continue;
      const start = normalized.indexOf(' ' + term + ' ');
      if (start >= 0) hits.push({ start, end:start + term.length, person });
    }
  }
  return hits.filter(h => !hits.some(t => t.start <= h.start && t.end >= h.end && t.end-t.start > h.end-h.start))
    .sort((a,b) => a.start-b.start);
}
export function resolveSubjects(question: string, registry: Registry, today: string,
  previousAnswer = '', extraTopics: Topic[] = []) {
  const window = period(question,today);
  const subjects = [...topics, ...extraTopics].filter(t =>
    [t.name,...t.aliases ?? []].some(name => contains(question,name)));
  const ward = question.match(/\bward\s+\d+\b/i)?.[0];
  if (ward) subjects.push({name:ward,kind:'place'});
  const found = new Map<string,KnownPerson>();
  const ambiguous = new Map<string,KnownPerson>();
  const offices = registry.offices.filter(o => o.phrases.some(s => contains(question,s)));
  const holds = (p: KnownPerson) => p.offices?.some(term => {
    if (!offices.some(o => o.key === term.office) || (term.from && term.from > window.to) ||
        (term.to && (term.source === 'reviewed-notice' ? term.to <= window.to : term.to < window.to))) return false;
    if (/\bsuspended\b/i.test(question)) return term.status === 'suspended';
    if (/\bacting\b/i.test(question)) return term.status === 'acting';
    return term.status !== 'suspended';
  });
  function decide(options: KnownPerson[]) {
    const unique = [...new Map(options.map(p => [p.id,p])).values()];
    const terms = new Set(unique.flatMap(p => p.context).filter(c => contains(question,c)));
    const context = unique.filter(p => [...terms].every(c => p.context.includes(c)) &&
      (!offices.length || holds(p)));
    const candidates = context.length === 1 ? context : unique;
    for (const p of candidates) (candidates.length === 1 ? found : ambiguous).set(p.id,p);
  }
  const ordinal = /\bthe (first|second|third|fourth) person\b/i.exec(question);
  const source = ordinal ? previousAnswer : question;
  const hits = names(source,registry.people);
  const positions = [...new Set(hits.map(h => h.start))];
  const index = ordinal ? ['first','second','third','fourth'].indexOf(ordinal[1].toLowerCase()) : -1;
  for (const pos of ordinal ? positions.slice(index,index+1) : positions) {
    decide(hits.filter(h => h.start === pos).map(h => h.person));
  }
  if (!ordinal && !hits.length) {
    const candidates = registry.people.filter(p => {
      const surname = p.name.split(' ').at(-1)!;
      return contains(question,surname) && !subjects.some(t => contains(t.name,surname));
    });
    if (!candidates.length) decide(registry.people.filter(holds));
    else if (candidates.length > 1 || candidates.some(p => holds(p) || p.context.some(c => contains(question,c)))) {
      decide(candidates);
    } else ambiguous.set(candidates[0].id,candidates[0]);
  }
  const people = [...found.values()];
  const unknown = !people.length && !ambiguous.size && !subjects.length
    ? question.match(/\b(?:who (?:is|was)|about|what happened to)\s+([\p{L}'-]+(?:\s+[\p{L}'-]+){1,3})/iu)?.[1] : undefined;
  return { people, ambiguous:[...ambiguous.values()], subjects, unknown, window, kind:classify(question),
    blocked: !!ambiguous.size || people.length > 4 || (!!ordinal && !people.length) };
}
export type Resolution = ReturnType<typeof resolveSubjects>;
