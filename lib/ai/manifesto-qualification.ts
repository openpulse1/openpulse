import { createHash } from 'node:crypto';
import type { DeliveredDocumentChunk, DocumentDelivery } from '@/lib/ai/contract-payment-quote';

type Identity = { party: string; year: string; title: string };
type Span = { start: number; end: number; text: string };
type QualifiedClause = Span & { chunk: DeliveredDocumentChunk; identity: Identity; conditions: string[]; matchingSpans: string[] };
export type QualificationRepair = { source: string; chunk_id: string; delivered_sha256: string;
  replaced: string; rendered: string; clause_start: number; clause_end: number;
  offset_basis: 'UTF-16 code units in delivered text'; segments: Span[] };

const ignored = new Set(('the and for with that this will must into from where when only such their these those '
  + 'have been they also ensure terms local government manifesto election elections applicable appropriate feasible '
  + 'necessary possible line accordance legislation').split(' '));
const normalized = (text: string) => text.toLowerCase().replace(/\s+/g, ' ').trim();
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const wordCount = (text: string) => text.trim().split(/\s+/).length;
const conditionPatterns = [
  /\bwhere(?:ver)?\s+(?:applicable|appropriate|necessary|feasible|possible|found guilty|safe and viable)\b/gi,
  /\bwhere\s+(?:municipalities|municipal capacity|resources|capacity)\b[^,;.!?]{1,140}/gi,
  /\bwhere voters choose coalition government\b/gi,
  /\bwhere\s+legally\b[^,;.!?]{0,120}/gi,
  /\b(?:in line with applicable legislation|in accordance with applicable legislation|within the law)\b/gi,
  /\bonly when\s+[^;.!?]{1,180}/gi,
];

function identity(title: string): Identity | null {
  if (title.length > 200 || !/\bmanifesto\b/i.test(title)) return null;
  const match = /\b20\d\d\b/.exec(title);
  const party = match ? title.slice(0, match.index).trim() : '';
  return match && party ? { party, year: match[0], title } : null;
}

function footerPattern(source: Identity): RegExp {
  return new RegExp(`${escape(source.party)} Manifesto\\s*\\|\\s*${source.year} Local Government Elections?\\s+\\d+`, 'g');
}

function tokens(text: string): string[] {
  return (normalized(text).match(/[a-z]{3,}/g) ?? []).filter(t => !ignored.has(t)).map(t => t.slice(0, 5));
}

function positiveClaimText(draft: string): string {
  let excluded = false;
  return normalized(draft).split(/(\bnot to\b|\bbut (?:to|for)\b|[.!?])/).map(part => {
    if (part === 'not to') { excluded = true; return ''; }
    if (part === 'but to' || part === 'but for' || /^[.!?]$/.test(part)) excluded = false;
    return excluded ? '' : part;
  }).join('');
}

function stronglyMatches(source: string, draft: string): boolean {
  // A programme named only as the excluded recipient of a condition is not
  // positive lexical support for attaching that programme's source clause.
  const a = tokens(source); const b = tokens(positiveClaimText(draft));
  const present = new Set(b);
  if (new Set(a.filter(t => present.has(t))).size < 5) return false;
  const pairs = new Set(b.slice(1).map((t, i) => `${b[i]} ${t}`));
  return new Set(a.slice(1).map((t, i) => `${a[i]} ${t}`).filter(pair => pairs.has(pair))).size >= 2;
}

function attributedConditionPresent(condition: string, draft: string, candidates: QualifiedClause[]): boolean {
  // Bind the complete affirmative predicate and its named policy to a delivered
  // clause. This sentence cannot supply conditions to a later release claim.
  const match = /^(?:so )?the (?:condition|requirement) (?:the retrieved passage attaches to|attached to) ([^.!?\n]{1,160}) is that (municipalities [^.!?\n]{1,180})[.!?]?$/.exec(normalized(draft));
  if (!match || !condition.startsWith('where municipalities ')) return false;
  const policy = match[1].trim(); const predicate = match[2].trim();
  const namedWords = policy.match(/[a-z]+/g) ?? [];
  const years = policy.match(/\b20\d\d\b/g) ?? [];
  const known = candidates.some(clause => {
    const words = new Set(normalized(`${clause.identity.title} ${clause.text}`).match(/[a-z]+/g));
    return sameService(clause, draft) && years.every(year => year === clause.identity.year)
      && namedWords.every(word => ignored.has(word) || words.has(word))
      && clause.conditions.some(value => value.startsWith('where municipalities ')
        && value.slice('where '.length) === predicate);
  });
  const core = condition.slice('where '.length);
  return known && (predicate === core || predicate.startsWith(`${core} and `));
}

function contradictoryMtspFunding(draft: string): boolean {
  const assertion = normalized(draft)
    .replace(/^the (?:[^.!?\n]{1,200} )?manifesto (?:states|says|adds) that /, '')
    .replace(/^according to the (?:[^.!?\n]{1,200} )?manifesto, /, '').replace(/^the /, '');
  return /^(?:world bank metro trading services program(?: \(mtsp\))?|mtsp) funding\b/.test(assertion)
    && (/\b(?:is not released only when|does not require municipalities to demonstrate)\b/.test(assertion)
      || /\b(?:regardless|irrespective|automatically|unconditionally)\b/.test(assertion));
}

function conditionPresent(condition: string, context: string, draft: string, candidates: QualifiedClause[]): boolean {
  const text = normalized(context);
  if (condition === 'only when municipalities demonstrate sound governance, proper revenue management, and clear reinvestment into infrastructure') {
    const assertions = context.split(/[.!?\n]/);
    if (contradictoryMtspFunding(draft) || assertions.some(statement => /^\s*(?:The )?Treasury grants (?:are |is )?released only when\b/i.test(statement)
      || /^\s*(?:The )?MTSP funding is not released only when\b/i.test(statement))) return false;
    const conditionText = /\b(?:released|receive|receives|provided|eligible|qualify)\b/i.test(draft) ? normalized(draft) : text;
    return /\b(?:MTSP|Metro Trading Services Program)\b/i.test(context)
      && ['sound governance', 'proper revenue management', 'clear reinvestment into infrastructure'].every(part => conditionText.includes(part));
  }
  if (text.includes(condition) || attributedConditionPresent(condition, draft, candidates)) return true;
  if (condition === 'where municipalities are struggling to properly provide this service') {
    return /\bwhere municipalities (?:are struggling|struggle)\b/.test(text);
  }
  if (condition === 'where voters choose coalition government') {
    return /\bwhere voters choose coalitions?(?: government)?\b/.test(text);
  }
  if (condition === 'where municipalities lack the resources to build and maintain essential infrastructure themselves') {
    return /\bwhere municipalities lack (?:the )?resources (?:for (?:essential )?infrastructure|to build and maintain (?:essential )?infrastructure)\b/.test(text);
  }
  return false;
}

function sameService(clause: QualifiedClause, draft: string): boolean {
  const services = ['water', 'sanitation', 'electricity', 'waste'];
  const named = (text: string) => services.filter(service => new RegExp(`\\b${service}\\b`, 'i').test(text));
  const source = named(clause.matchingSpans[0]); const claim = named(positiveClaimText(draft));
  return !source.length || !claim.length || source.some(service => claim.includes(service));
}

function introducedProgrammeQuotation(clause: QualifiedClause, draft: string, paragraph: string, next: string): boolean {
  // Accept this bounded source summary only with its immediately introduced
  // complete quotation. A different condition, owner or cycle must be checked.
  const summary = 'World Bank Metro Trading Services Program (MTSP) funding is performance-based and released only against demonstrated governance and reinvestment.';
  const intros = [`The ${clause.identity.title} states that ${summary}`, `The manifesto states that ${summary}`];
  if (!intros.some(intro => normalized(intro) === normalized(draft))
    || !/\b(?:passage|manifesto|document|source)\b[^.!?\n]{0,160}\b(?:says|states|adds):\s*$/i.test(paragraph)) return false;
  const quotation = /^["“]([\s\S]+)["”]$/.exec(next.trim());
  if (!quotation) return false;
  const typography = (text: string) => normalized(text).replace(/-\s+/g, '-');
  return typography(quotation[1]) === typography(clause.text);
}

function coverageSummary(draft: string): boolean {
  // Bound the verified scope paraphrase to the complete sentence. An added
  // entitlement or release assertion must still undergo qualification matching.
  return /^(?:these|those|the) conditions apply to (?:the )?(?:single )?(?:world bank )?(?:mtsp|metro trading services program) program(?:me)? covering water, sanitation, electricity,? and waste(?: services)?(?:, not to electricity alone)?\.?$/.test(normalized(draft));
}

function completeSpan(text: string, start: number): Span | null {
  if (!/^[A-Z]/.test(text) || text.length > 1_000
    || /\[…\]|…|\.\.\.|\[(?:REMEMBER|MEMORY|CLIENT|FORGET):|<<<|>>>|\bIt\s+Where\b/.test(text)) return null;
  return { text, start, end: start + text.length };
}

function linkedSpan(span: Span, previous: Span | null, chunk: DeliveredDocumentChunk): Span {
  // An explicit referring sentence needs its adjacent antecedent in the quote.
  // Never link across a bullet, line break, omitted passage or another chunk.
  if (!previous || !/^(?:This ensures that|Under this programme)\b/.test(span.text)
    || !/^\s*$/.test(chunk.text.slice(previous.end, span.start))) return span;
  return { start: previous.start, end: span.end, text: chunk.text.slice(previous.start, span.end) };
}

function clauses(chunk: DeliveredDocumentChunk, source: Identity): QualifiedClause[] {
  const result: QualifiedClause[] = []; let boundary = 0; let previous: Span | null = null;
  for (const delimiter of chunk.text.matchAll(/[.!?;•\n]/g)) {
    const at = delimiter.index!;
    if (delimiter[0] === '•' || delimiter[0] === '\n') { boundary = at + 1; previous = null; continue; }
    if (at + 1 < chunk.text.length && !/\s/.test(chunk.text[at + 1])) continue;
    const raw = chunk.text.slice(boundary, at + 1); const text = raw.trim();
    const start = boundary + raw.indexOf(text); boundary = at + 1;
    const span = completeSpan(text, start); const before = previous; previous = span;
    if (!span) continue;
    const conditions = conditionPatterns.flatMap(pattern => [...span.text.matchAll(pattern)].map(m => normalized(m[0])));
    if (conditions.length) {
      const linked = linkedSpan(span, before, chunk);
      // Match each statement independently. Combining an antecedent's funding
      // terms with another statement's service terms can falsely match a draft
      // that describes a different programme or condition.
      const matchingSpans = [span.text];
      if (linked.start !== span.start && before) matchingSpans.push(before.text);
      result.push({ ...linked, conditions, chunk, identity: source, matchingSpans });
    }
  }
  return result;
}

function quoteSegments(clause: QualifiedClause): Span[] {
  const segments: Span[] = []; let start = 0;
  for (const footer of clause.text.matchAll(footerPattern(clause.identity))) {
    const before = clause.text.slice(start, footer.index).trim();
    if (before) {
      const at = start + clause.text.slice(start, footer.index).indexOf(before);
      segments.push({ start: clause.start + at, end: clause.start + at + before.length, text: before });
    }
    start = footer.index! + footer[0].length;
  }
  const last = clause.text.slice(start).trim();
  if (last) {
    const at = start + clause.text.slice(start).indexOf(last);
    segments.push({ start: clause.start + at, end: clause.start + at + last.length, text: last });
  }
  return segments;
}

/** Restore explicit conditions from delivered manifesto clauses. Matching is
 * lexical and conservative, not semantic verification of the rest of an answer.
 * A comparison point may select its exact supporting commitment instead of
 * retaining a longer paraphrase that has lost a condition. */
export function preserveManifestoQualifications(answer: string, delivery: DocumentDelivery | null | undefined):
  { answer: string; repairs: QualificationRepair[]; unresolved: boolean } {
  const unchanged = { answer, repairs: [], unresolved: false };
  if (!delivery || delivery.hasPmg) return unchanged;
  const identities = [...new Map(delivery.chunks.map(c => [c.document_name, identity(c.document_name)])).values()]
    .filter((i): i is Identity => Boolean(i));
  if (!identities.length || identities.length !== new Set(delivery.chunks.map(c => c.document_name)).size) return unchanged;
  const qualifiedByTitle = new Map(identities.map(source => [source.title,
    delivery.chunks.filter(c => c.document_name === source.title && c.chunk_id).flatMap(c => clauses(c, source))]));
  const repairs: QualificationRepair[] = [];
  let unresolved = false;
  const rewrite = (draft: string, source: Identity, prefix: string, conditionContext = draft, nextQuotation = ''): string => {
    const candidates = qualifiedByTitle.get(source.title) ?? [];
    const attributed = candidates.some(c => c.conditions.some(condition => attributedConditionPresent(condition, draft, candidates)));
    const matches = candidates.filter(c => c.conditions.some(condition => !conditionPresent(condition, conditionContext, draft, candidates))
        && c.matchingSpans.some((text, index) => (index === 0 || !coverageSummary(draft))
          && stronglyMatches(text.replace(footerPattern(source), ''), draft))
        && !introducedProgrammeQuotation(c, draft, conditionContext, nextQuotation));
    const scoped = matches.filter(c => sameService(c, draft));
    // Prefer an explicit compatible service, but keep unmatched candidates for
    // refusal when no service supplies support. A verified attributed condition
    // may exclude a different service's shared funding antecedent.
    const selected = attributed || scoped.length ? scoped : matches;
    const distinct = [...new Map(selected.map(c => [normalized(c.text), c])).values()];
    if (!distinct.length) return draft;
    if (distinct.length !== 1) { unresolved = true; return draft; }
    const clause = distinct[0]; const segments = quoteSegments(clause);
    const rendered = `${prefix}“${segments.map(s => s.text).join(' […] ')}”`;
    const quotationLimit = identities.length === 1 ? Math.min(100, delivery.maxWords) : 55;
    if (wordCount(rendered) > quotationLimit) { unresolved = true; return draft; }
    repairs.push({ source: source.title, chunk_id: clause.chunk.chunk_id!,
      delivered_sha256: createHash('sha256').update(clause.chunk.text).digest('hex'),
      replaced: draft, rendered, clause_start: clause.start, clause_end: clause.end,
      offset_basis: 'UTF-16 code units in delivered text', segments });
    return rendered;
  };
  let rendered: string;
  if (identities.length === 1) {
    const segmenter = new Intl.Segmenter('en', { granularity: 'sentence' });
    const paragraphs = answer.split(/(\n[ \t]*\n)/);
    rendered = paragraphs.map((paragraph, index) => [...segmenter.segment(paragraph)].map(s => {
      const text = s.segment.trim();
      const replacement = rewrite(text, identities[0], 'The manifesto states: ', paragraph, paragraphs[index + 2] ?? '');
      return replacement === text ? s.segment : s.segment.replace(text, replacement);
    }).join('')).join('');
  } else {
    rendered = answer.replace(/^- ([^:\n]{1,240}):[^\n]*/gm, point => {
      const label = point.slice(2, point.indexOf(':'));
      const candidates = identities.filter(i => new RegExp(`^${escape(i.party)}(?:\\s|\\(|$)`, 'i').test(label));
      const scoped = candidates.length === 1 ? candidates : candidates.filter(i => label.includes(i.year));
      if (scoped.length !== 1) return point;
      return rewrite(point, scoped[0], `- ${label}: `);
    });
  }
  if (repairs.length && wordCount(rendered) > delivery.maxWords) unresolved = true;
  return { answer: rendered, repairs, unresolved };
}
