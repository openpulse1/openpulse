import { z } from 'zod';
import { sha256 } from '../non-parliament-evidence';
import { foldPassage, headAliases, mentions, statedDate, visiblePageText } from './institution-heads';
import { INSTITUTION_BODIES } from './institutions';

const bodyId = z.enum(INSTITUTION_BODIES.map(body => body.id));
const office = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('police') }).strict(),
  z.object({ kind: z.literal('cabinet'), position: z.enum(['minister', 'deputy_minister', 'president', 'deputy_president']),
    portfolio: z.string().trim().min(1).max(150).nullable() }).strict(),
  z.object({ kind: z.literal('institution'), body: bodyId }).strict(),
]);
type Office = z.infer<typeof office>;

export const termCaptureTarget = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('cabinet_notice'), url: z.string().max(2_048) }).strict(),
  z.object({ kind: z.literal('appointment_notice'), body: bodyId, url: z.string().max(2_048) }).strict(),
]);
type Target = z.infer<typeof termCaptureTarget>;
export type OfficeTermNotice = Readonly<Omit<Target, 'url'> & {
  body?: z.infer<typeof bodyId> | null;
  sourceUrl: string; sourceSha256: string; retrievedAt: string; status: number; bytes: Buffer;
}>;

export function isOfficeTermNoticeUrl(url: URL) {
  if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash || url.search) return false;
  if (url.hostname === 'www.gov.za') return /^\/(?:news\/(?:media-statements|speeches|cabinet-statements|media-advisories\/government-activities)|documents\/notices)\/[^/]/u.test(url.pathname);
  if (url.hostname === 'www.thepresidency.gov.za' || url.hostname === 'thepresidency.gov.za') {
    return /^\/(?:news\/[^/]|media-statements\/[^/]|president-[-a-z0-9]+\/?$|swearing-[-a-z0-9]+\/?$)/u.test(url.pathname);
  }
  return url.hostname === 'www.justice.gov.za' && url.pathname.startsWith('/m_statements/');
}

const slug = (value: string) => value.toLowerCase().normalize('NFKD').replace(/\p{M}/gu, '')
  .replace(/[^a-z0-9]+/gu, '-').replace(/^-|-$/gu, '');

export function describeTermOffice(value: Office) {
  if (value.kind === 'institution') {
    const body = INSTITUTION_BODIES.find(item => item.id === value.body)!;
    const titles = [body.headTitle, ...headAliases[body.id] ?? []];
    const bodyNames = [body.officialName, ...body.aliases];
    return {
      key: `head-of-${body.id}`, titles, bodyNames,
      phrases: bodyNames.flatMap(name => [`${body.headTitle} of the ${name}`, `${body.headTitle} of ${name}`, `${name} ${body.headTitle}`]),
    };
  }
  if (value.kind === 'cabinet' && (value.position === 'president' || value.position === 'deputy_president')) {
    const title = value.position === 'president' ? 'President' : 'Deputy President';
    const phrases = [`${title} of South Africa`, `${title} of the Republic`];
    return { key: `${slug(title)}-of-south-africa`, titles: [title, ...phrases], bodyNames: [], phrases };
  }
  const portfolio = value.kind === 'police' ? 'Police' : value.portfolio!;
  const title = value.kind === 'cabinet' && value.position === 'deputy_minister' ? 'Deputy Minister' : 'Minister';
  const phrases = [`${title} of ${portfolio}`, `${title} for ${portfolio}`, `${portfolio} ${title}`];
  const titles = [...phrases, `${title}, ${portfolio}`, `${title}: ${portfolio}`];
  return { key: `${slug(title)}-of-${slug(portfolio)}`, titles, bodyNames: [], phrases };
}

const day = z.iso.date();
const notice = z.object({
  sourceSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  passage: z.string().min(1).max(20_000),
}).strict().readonly();
const term = z.object({
  person: z.object({
    id: z.string().regex(/^(?:mp|cabinet|office|head|office-person):[a-z0-9][a-z0-9:-]{0,150}$/u),
    name: z.string().trim().min(1).max(150),
  }).strict().readonly(),
  office: office.readonly(),
  status: z.enum(['substantive', 'acting', 'suspended']),
  from: day,
  to: day.nullable(),
  notice,
  endNotice: notice.optional(),
  reviewedBy: z.literal('founder'),
  reviewedOn: day,
}).strict().readonly();
const reviewFile = z.object({ version: z.literal('reviewed-office-terms-v1'), terms: z.array(term).max(1_000) }).strict();

type ReviewedTerm = z.infer<typeof term>;
export type ReviewedOfficeTerms = readonly ReviewedTerm[];

export class OfficeTermError extends Error {
  constructor(readonly code: 'INVALID_OFFICE_TERM_REVIEW' | 'INVALID_TERM_DATES' | 'TERM_END_NOTICE_REQUIRED'
  | 'TERM_NOTICE_INVALID' | 'TERM_PASSAGE_NOT_FOUND' | 'TERM_PASSAGE_MISMATCH' | 'OFFICE_TERMS_OVERLAP'
  | 'UNBOUND_OFFICE_TERM_PERSON') {
    super(code);
    this.name = 'OfficeTermError';
  }
}

const issued = new WeakSet<ReviewedOfficeTerms>();

export function assertReviewedOfficeTerms(terms: ReviewedOfficeTerms) {
  if (!issued.has(terms)) throw new OfficeTermError('INVALID_OFFICE_TERM_REVIEW');
}

function verifyNotice(archives: readonly OfficeTermNotice[], claim: ReviewedTerm, ending: boolean) {
  const proof = ending ? claim.endNotice! : claim.notice;
  const institution = claim.office.kind === 'institution';
  const page = archives.find(candidate => {
    if (candidate.sourceSha256 !== proof.sourceSha256 || candidate.kind !== (institution ? 'appointment_notice' : 'cabinet_notice')) return false;
    if (claim.office.kind === 'institution' && candidate.body !== claim.office.body) return false;
    const url = URL.parse(candidate.sourceUrl);
    return url && isOfficeTermNoticeUrl(url) && candidate.status === 200 && candidate.bytes.length > 0
      && candidate.bytes.length <= 2 * 1024 * 1024 && sha256(candidate.bytes) === candidate.sourceSha256
      && z.iso.datetime({ offset: true }).safeParse(candidate.retrievedAt).success
      && candidate.retrievedAt.slice(0, 10) <= claim.reviewedOn;
  });
  if (!page) throw new OfficeTermError('TERM_NOTICE_INVALID');
  const passage = foldPassage(proof.passage);
  if (!passage || !visiblePageText(page.bytes).includes(passage)) throw new OfficeTermError('TERM_PASSAGE_NOT_FOUND');
  const { titles, bodyNames } = describeTermOffice(claim.office);
  const title = titles.some(label => mentions(passage, label));
  const senior = claim.office.kind === 'police'
    || (claim.office.kind === 'cabinet' && ['minister', 'president'].includes(claim.office.position));
  const cabinetPortfolio = claim.office.kind === 'cabinet' ? claim.office.portfolio : null;
  const portfolio = claim.office.kind === 'police' ? 'Police' : cabinetPortfolio;
  const deputy = titles.some(label => mentions(passage, 'Deputy ' + label))
    || Boolean(portfolio && mentions(passage, portfolio + ' Deputy Minister'));
  const dateText = passage.replace(/\b(\d{1,2})(?:st|nd|rd|th)(?= [a-z])/giu, '$1')
    .replace(/\b([a-z]+),(?= \d{4}\b)/giu, '$1');
  if (!mentions(passage, claim.person.name) || !title || (senior && deputy)
    || (bodyNames.length && !bodyNames.some(name => mentions(passage, name)))
    || !supportsStatus(passage, titles, claim.status, ending) || !statedDate(dateText, ending ? claim.to : claim.from)) {
    throw new OfficeTermError('TERM_PASSAGE_MISMATCH');
  }
}

const startWording = [
  'appoint', 'appoints', 'appointed', 'appointment', 'designate', 'designates', 'designated', 'designation',
  'assigned', 'sworn in', 'swearing in', 'swearing-in', 'assume', 'assumes', 'assumed', 'take office',
  'takes office', 'commence', 'commences',
];
const endWording = [
  'end', 'ended', 'ends', 'until', 'cease', 'ceases', 'remove', 'removes', 'removed', 'removal',
  'dismiss', 'dismisses', 'dismissed', 'resign', 'resigns', 'resigned', 'resignation',
  'terminate', 'terminates', 'terminated', 'termination', 'expire', 'expires', 'expired', 'expiry',
  'conclude', 'concludes',
];
const suspensionWording = ['suspend', 'suspends', 'suspended', 'suspension', 'leave of absence', 'placed on leave', 'put on leave'];
const reinstatementWording = ['reinstate', 'reinstates', 'reinstated', 'reinstatement', 'uplift', 'uplifts', 'uplifted'];

function supportsStatus(passage: string, titles: readonly string[], status: ReviewedTerm['status'], ending: boolean) {
  const has = (wording: readonly string[]) => wording.some(text => mentions(passage, text));
  const suspended = has(suspensionWording);
  const resumed = has(reinstatementWording) || /\bresum(?:es?|ed|ing) (?:his |her |their )?(?:full )?duties\b/iu.test(passage);
  // A status can end even if the person's underlying appointment continues.
  if (ending) {
    return has(endWording) || (status === 'suspended' && resumed) || (status === 'substantive' && suspended && !resumed);
  }
  const acting = titles.some(label => has([`Acting ${label}`, `Acting: ${label}`, `${label} (Acting)`]))
    || has(['in an acting capacity']);
  if (status === 'acting') return acting && has(startWording);
  if (status === 'suspended') return suspended && !resumed && !acting;
  return !acting && (resumed || (!suspended && has(startWording)));
}

function overlaps(left: ReviewedTerm, right: ReviewedTerm) {
  return (!left.to || right.from < left.to) && (!right.to || left.from < right.to);
}

function canShareOffice(left: ReviewedTerm, right: ReviewedTerm) {
  return left.person.id !== right.person.id && (
    (left.status === 'acting' && right.status === 'suspended') ||
    (left.status === 'suspended' && right.status === 'acting')
  );
}

function verifyTerm(archives: readonly OfficeTermNotice[], claim: ReviewedTerm) {
  if (claim.office.kind === 'cabinet') {
    const minister = claim.office.position === 'minister' || claim.office.position === 'deputy_minister';
    const validPortfolio = minister ? Boolean(claim.office.portfolio && slug(claim.office.portfolio)) : claim.office.portfolio === null;
    if (!validPortfolio) throw new OfficeTermError('INVALID_OFFICE_TERM_REVIEW');
  }
  if (claim.to && claim.to <= claim.from) throw new OfficeTermError('INVALID_TERM_DATES');
  if (Boolean(claim.to) !== Boolean(claim.endNotice)) throw new OfficeTermError('TERM_END_NOTICE_REQUIRED');
  verifyNotice(archives, claim, false);
  if (claim.endNotice) verifyNotice(archives, claim, true);
}

/** Checked, half-open terms. The end is the first day the person no longer holds that status. */
export function reviewOfficeTerms(archives: readonly OfficeTermNotice[], input: unknown): ReviewedOfficeTerms {
  const parsed = reviewFile.safeParse(input);
  if (!parsed.success) throw new OfficeTermError('INVALID_OFFICE_TERM_REVIEW');
  const offices = new Map<string, ReviewedTerm[]>();
  for (const claim of parsed.data.terms) {
    verifyTerm(archives, claim);
    const { key } = describeTermOffice(claim.office);
    const peers = offices.get(key) ?? [];
    if (peers.some(other => overlaps(claim, other) && !canShareOffice(claim, other))) {
      throw new OfficeTermError('OFFICE_TERMS_OVERLAP');
    }
    peers.push(claim);
    offices.set(key, peers);
  }
  const result = Object.freeze(parsed.data.terms);
  issued.add(result);
  return result;
}
