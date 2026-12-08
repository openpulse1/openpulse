import { load } from 'cheerio';
import { z } from 'zod';
import { stableJson } from '../discovery';
import { sha256 } from '../non-parliament-evidence';
import { INSTITUTION_SUBJECTS, isInstitutionAppointmentUrl, resolveInstitutionBody } from './institutions';

type Body = typeof INSTITUTION_SUBJECTS[number];
type SourceKind = 'body_page' | 'appointment_notice' | 'statute' | 'news';

export interface InstitutionPage {
  body: Body['id'];
  kind: SourceKind;
  sourceUrl: string;
  sourceSha256: string;
  retrievedAt: string;
  status: number;
  bytes: Buffer;
}

type PageEvidence = Readonly<Pick<InstitutionPage, 'sourceUrl' | 'sourceSha256' | 'retrievedAt' | 'kind'> & { passage: string }>;
/** The founder's own statement of an office. It needs no page. It outranks page evidence only when
 * that individual decision says so; the founder grants this per office, not as a general rule. */
type AttestationEvidence = Readonly<{
  kind: 'founder_attestation'; attestedOn: string; statement: string; overridesPageEvidence: boolean;
}>;
type Evidence = PageEvidence | AttestationEvidence;
type Head = {
  type: 'holds office in';
  body: Body['id'];
  personName: string;
  headTitle: string;
  status: 'substantive' | 'acting';
  effectiveDate: string | null;
  departureDate: string | null;
};
type Parent = { type: 'part of'; body: Body['id']; parent: Body['id'] };
type Proposal = Readonly<(Head | Parent) & { proposalId: string; evidence: Evidence }>;
type Accepted = Readonly<Proposal & {
  verification: Readonly<{ reviewedBy: 'founder'; verifiedOn: string; reviewDue: string; rationale: string }>;
}>;
type AcceptedHead = Extract<Accepted, { type: 'holds office in' }>;

export class InstitutionReviewError extends Error {
  constructor(readonly code: 'INVALID_CAPTURE' | 'INVALID_REVIEW' | 'UNKNOWN_PROPOSAL' | 'DUPLICATE_REVIEW'
    | 'UNKNOWN_SOURCE_SHA256' | 'PASSAGE_NOT_FOUND' | 'PASSAGE_FACT_MISMATCH') {
    super(code);
    this.name = 'InstitutionReviewError';
  }
}

const date = z.iso.date();
const digest = z.string().regex(/^[0-9a-f]{64}$/u);
const reviewedPassage = z.object({
  body: z.enum(INSTITUTION_SUBJECTS.map(body => body.id)),
  type: z.literal('holds office in'),
  personName: z.string().trim().min(1).max(150),
  headTitle: z.string().trim().min(1).max(150),
  status: z.enum(['substantive', 'acting']),
  effectiveDate: date.nullable().default(null),
  departureDate: date.nullable().default(null),
  sourceSha256: digest,
  passage: z.string().max(20_000).optional(),
}).strict();
const reviewer = {
  reviewed_by: z.literal('founder'),
  reviewed_at: date,
  rationale: z.string().trim().min(1).max(2_000),
};
const attestedHead = reviewedPassage.omit({ sourceSha256: true, passage: true })
  .extend({ overridesPageEvidence: z.boolean() }).strict();
const reviewedFile = z.object({
  version: z.literal('institution-reviewed-facts-v1'),
  accepted: z.array(z.union([
    z.object({ ...reviewer, proposal_id: digest }).strict(),
    z.object({ ...reviewer, proposal: reviewedPassage }).strict(),
    z.object({ ...reviewer, attestation: attestedHead }).strict(),
  ])).max(200),
}).strict();

const bodyForId = (id: Body['id']) => INSTITUTION_SUBJECTS.find(body => body.id === id);
const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

function checkPage(page: InstitutionPage, body: Body) {
  const url = URL.parse(page.sourceUrl);
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.port || url.hash || page.status !== 200
    || !z.iso.datetime({ offset: true }).safeParse(page.retrievedAt).success
    || page.bytes.length === 0 || page.bytes.length > 2 * 1024 * 1024
    || page.sourceSha256 !== sha256(page.bytes)) return false;

  // A same-site redirect may drop the www label (SAHRC serves its pages on the bare domain).
  if (page.kind === 'body_page') return url.hostname === body.host || 'www.' + url.hostname === body.host;
  if (page.kind === 'appointment_notice') return isInstitutionAppointmentUrl(url, body.host);
  return page.kind === 'statute' && (
    (url.hostname === 'www.gov.za' && url.pathname.startsWith('/documents/acts/'))
    || (url.hostname === 'www.justice.gov.za' && url.pathname.startsWith('/legislation/acts/'))
  );
}

function parseHead(body: Body, passage: string): Head | null {
  if (!body.headTitle) return null;
  const bodyNames = [body.officialName, ...body.aliases].map(escape).join('|');
  const pattern = new RegExp(
    '^The (?:(Acting) )?' + escape(body.headTitle) + ' of (?:' + bodyNames + ') is ([^,]+?)'
      + '(?:, effective (\\d{4}-\\d{2}-\\d{2}))?(?:, until (\\d{4}-\\d{2}-\\d{2}))?\\.$',
    'iu',
  );
  const match = pattern.exec(passage);
  if (!match) return null;
  const [, acting, personName, effectiveDate, departureDate] = match;
  if (!personName || !/^\p{L}[\p{L}\p{M} .'’‑-]{1,148}\p{L}$/u.test(personName) || !personName.includes(' ')) return null;
  if ([effectiveDate, departureDate].some(value => value !== undefined && !date.safeParse(value).success)) return null;
  if (effectiveDate && departureDate && effectiveDate >= departureDate) return null;
  return {
    type: 'holds office in', body: body.id, personName, headTitle: body.headTitle,
    status: acting ? 'acting' : 'substantive',
    effectiveDate: effectiveDate ?? null, departureDate: departureDate ?? null,
  };
}

function parseParent(body: Body, passage: string): Parent | null {
  if (!body.parent) return null;
  const statement = /^(.+?) (?:is|forms) part of (.+?)\.$/iu.exec(passage);
  if (!statement) return null;
  if (resolveInstitutionBody(statement[1]!)?.id !== body.id || resolveInstitutionBody(statement[2]!)?.id !== body.parent) return null;
  return { type: 'part of', body: body.id, parent: body.parent };
}

function makeProposal(fact: Head | Parent, page: InstitutionPage, passage: string): Proposal {
  const evidence: Evidence = Object.freeze({
    kind: page.kind, sourceUrl: page.sourceUrl, sourceSha256: page.sourceSha256,
    retrievedAt: page.retrievedAt, passage,
  });
  return sealProposal(fact, evidence);
}

function sealProposal(fact: Head | Parent, evidence: Evidence): Proposal {
  const record = { ...fact, evidence };
  return Object.freeze({ ...record, proposalId: sha256(stableJson(record)) });
}

const overridesPages = (fact: { evidence: Evidence }) =>
  fact.evidence.kind === 'founder_attestation' && fact.evidence.overridesPageEvidence;

function makeAttestedProposal(claim: z.output<typeof attestedHead>, attestedOn: string, statement: string): Proposal {
  const body = bodyForId(claim.body);
  if (!body?.headTitle) throw new InstitutionReviewError('PASSAGE_FACT_MISMATCH');
  const titles = [body.headTitle, ...headAliases[body.id] ?? []];
  if (!titles.some(title => foldPassage(title).toLowerCase() === foldPassage(claim.headTitle).toLowerCase())
    || !/^\p{L}[\p{L}\p{M} .'’‑-]{1,148}\p{L}$/u.test(claim.personName) || !claim.personName.includes(' ')
    || (claim.effectiveDate && claim.departureDate && claim.effectiveDate >= claim.departureDate)
    || (claim.effectiveDate && claim.effectiveDate > attestedOn)) {
    throw new InstitutionReviewError('PASSAGE_FACT_MISMATCH');
  }
  const { type, body: bodyId, personName, status, effectiveDate, departureDate, overridesPageEvidence } = claim;
  return sealProposal({ type, body: bodyId, personName, headTitle: body.headTitle, status, effectiveDate, departureDate },
    Object.freeze({ kind: 'founder_attestation', attestedOn, statement, overridesPageEvidence }));
}

/** Supports explicit statements in a single main section. */
export function proposeInstitutionFacts(page: InstitutionPage): Proposal[] {
  if (page.kind === 'news') return [];
  const body = bodyForId(page.body);
  if (!body || !checkPage(page, body)) throw new InstitutionReviewError('INVALID_CAPTURE');

  const $ = load(page.bytes.toString('utf8'));
  const main = $('main');
  if (main.length !== 1) return [];
  return main.find('p').toArray().flatMap(element => {
    const passage = $(element).text().trim();
    const head = page.kind === 'statute' ? null : parseHead(body, passage);
    const parent = page.kind === 'appointment_notice' ? null : parseParent(body, passage);
    return [head, parent].flatMap(fact => fact ? [makeProposal(fact, page, passage)] : []);
  });
}

export const headAliases: Partial<Record<Body['id'], readonly string[]>> = {
  npa: ['NDPP'], treasury: ['Director General', 'DG'], ssa: ['Director General', 'DG'],
  agsa: ['AG'], iec: ['Chair'], sahrc: ['Chair'], jsc: ['Chair'],
};
export const foldPassage = (value: string) => value.normalize('NFKC').replace(/\s+/gu, ' ').trim();

export function visiblePageText(bytes: Buffer) {
  const $ = load(bytes.toString('utf8'));
  $('script, style, template, noscript, svg, [hidden], [aria-hidden="true"], dialog:not([open])').remove();
  $('[style]').each((_index, element) => {
    const style = $(element).attr('style')!.replace(/\s+/gu, '').toLowerCase();
    if (/(?:^|;)(?:display:none|visibility:hidden|content-visibility:hidden)(?:!important)?(?:;|$)/u.test(style)) {
      $(element).remove();
    }
  });
  $('details:not([open])').each((_index, element) => {
    $(element).contents().not($(element).children('summary').first()).remove();
  });
  $('br, p, div, section, article, header, footer, nav, aside, main, h1, h2, h3, h4, h5, h6, li, dt, dd, td, th').before(' ').after(' ');
  return foldPassage($('body').text());
}

export function mentions(passage: string, label: string) {
  return new RegExp('(?<![\\p{L}\\p{M}\\p{N}])' + escape(foldPassage(label)) + '(?![\\p{L}\\p{M}\\p{N}])', 'iu').test(passage);
}

const writtenDate = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
export const statedDate = (passage: string, value: string | null) =>
  value === null || mentions(passage, value) || mentions(passage, writtenDate.format(new Date(value)));

function passageSupportsHead(body: Body, claim: z.output<typeof reviewedPassage>, passage: string) {
  const titles = [body.headTitle!, ...headAliases[body.id] ?? []];
  if (!titles.some(title => foldPassage(title).toLowerCase() === foldPassage(claim.headTitle).toLowerCase())) return false;
  if (!mentions(passage, claim.personName) || !titles.some(title => mentions(passage, title))) return false;
  const acting = titles.some(title => ['Acting ' + title, 'Acting: ' + title, title + ' (Acting)']
    .some(label => mentions(passage, label))) || mentions(passage, 'in an acting capacity');
  if (acting !== (claim.status === 'acting')) return false;
  if (claim.effectiveDate && claim.departureDate && claim.effectiveDate >= claim.departureDate) return false;
  return statedDate(passage, claim.effectiveDate) && statedDate(passage, claim.departureDate);
}

function makeReviewedPassageProposal(pages: readonly InstitutionPage[], claim: z.output<typeof reviewedPassage>): Proposal {
  const matchingSources = pages.filter(page => page.sourceSha256 === claim.sourceSha256);
  if (!matchingSources.length) throw new InstitutionReviewError('UNKNOWN_SOURCE_SHA256');
  const body = bodyForId(claim.body);
  const page = matchingSources.find(source => source.body === claim.body && (
    source.kind === 'body_page' || source.kind === 'appointment_notice'
  ));
  if (!body?.headTitle || !page) throw new InstitutionReviewError('PASSAGE_FACT_MISMATCH');
  if (!checkPage(page, body)) throw new InstitutionReviewError('INVALID_CAPTURE');
  const passage = foldPassage(claim.passage ?? '');
  if (!claim.passage || !passage || !visiblePageText(page.bytes).includes(passage)) {
    throw new InstitutionReviewError('PASSAGE_NOT_FOUND');
  }
  if (!passageSupportsHead(body, claim, passage)) throw new InstitutionReviewError('PASSAGE_FACT_MISMATCH');
  const { type, body: bodyId, personName, status, effectiveDate, departureDate } = claim;
  return makeProposal({ type, body: bodyId, personName, headTitle: body.headTitle, status, effectiveDate, departureDate }, page, claim.passage);
}

const issued = new WeakSet<readonly Accepted[]>();

/** Founder receipts identify proposals rebuilt from archived bytes. */
export function reviewInstitutionFacts(pages: readonly InstitutionPage[], input: unknown): readonly Accepted[] {
  const parsed = reviewedFile.safeParse(input);
  if (!parsed.success) throw new InstitutionReviewError('INVALID_REVIEW');
  const proposals = new Map(pages.flatMap(proposeInstitutionFacts).map(proposal => [proposal.proposalId, proposal]));
  const seen = new Set<string>();
  const proposalFor = (review: typeof parsed.data.accepted[number]) => {
    if ('attestation' in review) return makeAttestedProposal(review.attestation, review.reviewed_at, review.rationale);
    if ('proposal' in review) return makeReviewedPassageProposal(pages, review.proposal);
    return proposals.get(review.proposal_id);
  };
  const facts = parsed.data.accepted.map(review => {
    const proposal = proposalFor(review);
    if (!proposal) throw new InstitutionReviewError('UNKNOWN_PROPOSAL');
    if (seen.has(proposal.proposalId)) throw new InstitutionReviewError('DUPLICATE_REVIEW');
    seen.add(proposal.proposalId);
    const verifiedOn = review.reviewed_at;
    if (proposal.evidence.kind !== 'founder_attestation'
      && verifiedOn < new Date(proposal.evidence.retrievedAt).toISOString().slice(0, 10)) {
      throw new InstitutionReviewError('INVALID_REVIEW');
    }
    const reviewDue = new Date(Date.parse(verifiedOn) + 30 * 86_400_000).toISOString().slice(0, 10);
    if (!date.safeParse(reviewDue).success) throw new InstitutionReviewError('INVALID_REVIEW');
    const verification = Object.freeze({ reviewedBy: review.reviewed_by, verifiedOn, reviewDue, rationale: review.rationale });
    return Object.freeze({ ...proposal, verification });
  });
  Object.freeze(facts);
  issued.add(facts);
  return facts;
}

export function resolveInstitutionHead(
  { body, asOf, context }: { body: string; asOf: string; context?: string },
  accepted?: readonly Accepted[],
) {
  if (!accepted || !issued.has(accepted) || !date.safeParse(asOf).success) return null;
  const subject = resolveInstitutionBody(body, context);
  if (!subject) return null;
  const current = accepted.filter((fact): fact is AcceptedHead => fact.type === 'holds office in' && fact.body === subject.id
    && fact.verification.verifiedOn <= asOf && (!fact.effectiveDate || fact.effectiveDate <= asOf)
    && (!fact.departureDate || asOf < fact.departureDate));
  // An attestation the founder marked as overriding page evidence decides the office; otherwise the latest fact does.
  const overriding = current.filter(overridesPages);
  const heads = (overriding.length ? overriding : current)
    .sort((first, second) => second.verification.verifiedOn.localeCompare(first.verification.verifiedOn));
  const latest = heads[0];
  if (!latest) return null;
  const conflicts = heads.some(head => head.verification.verifiedOn === latest.verification.verifiedOn
    && (head.personName !== latest.personName || head.status !== latest.status
      || head.effectiveDate !== latest.effectiveDate || head.departureDate !== latest.departureDate));
  if (conflicts) return null;
  if (asOf >= latest.verification.reviewDue) {
    return { ...latest, status: 'review_due' as const, lastVerifiedStatus: latest.status };
  }
  return latest;
}
