import { load } from 'cheerio';
import { z } from 'zod';
import { stableJson } from '../discovery';
import { sha256 } from '../non-parliament-evidence';
import { INSTITUTION_SUBJECTS, resolveInstitutionBody } from './institutions';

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

type Evidence = Readonly<Pick<InstitutionPage, 'sourceUrl' | 'sourceSha256' | 'retrievedAt' | 'kind'> & { passage: string }>;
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
  constructor(readonly code: 'INVALID_CAPTURE' | 'INVALID_REVIEW' | 'UNKNOWN_PROPOSAL' | 'DUPLICATE_REVIEW') {
    super(code);
    this.name = 'InstitutionReviewError';
  }
}

const date = z.iso.date();
const digest = z.string().regex(/^[0-9a-f]{64}$/u);
const reviewedFile = z.object({
  version: z.literal('institution-reviewed-facts-v1'),
  accepted: z.array(z.object({
    proposal_id: digest,
    reviewed_by: z.literal('founder'),
    reviewed_at: date,
    rationale: z.string().trim().min(1).max(2_000),
  }).strict()).max(200),
}).strict();

const bodyForId = (id: Body['id']) => INSTITUTION_SUBJECTS.find(body => body.id === id);
const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

function checkPage(page: InstitutionPage, body: Body) {
  const url = URL.parse(page.sourceUrl);
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.port || url.hash || page.status !== 200
    || !z.iso.datetime({ offset: true }).safeParse(page.retrievedAt).success
    || page.bytes.length === 0 || page.bytes.length > 2 * 1024 * 1024
    || page.sourceSha256 !== sha256(page.bytes)) return false;

  if (page.kind === 'body_page') return url.hostname === body.host;
  if (page.kind === 'appointment_notice') {
    return url.hostname === body.host || (url.hostname === 'www.gov.za' && url.pathname.startsWith('/documents/notices/'));
  }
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

/** Supports explicit statements in a single main section. Other layouts stay pending capture. */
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
    return [head, parent].flatMap(fact => {
      if (!fact) return [];
      const evidence: Evidence = Object.freeze({
        kind: page.kind, sourceUrl: page.sourceUrl, sourceSha256: page.sourceSha256,
        retrievedAt: page.retrievedAt, passage,
      });
      const record = { ...fact, evidence };
      return [Object.freeze({ ...record, proposalId: sha256(stableJson(record)) })];
    });
  });
}

const issued = new WeakSet<readonly Accepted[]>();

/** Founder receipts identify proposals rebuilt from archived bytes. */
export function reviewInstitutionFacts(pages: readonly InstitutionPage[], input: unknown): readonly Accepted[] {
  const parsed = reviewedFile.safeParse(input);
  if (!parsed.success) throw new InstitutionReviewError('INVALID_REVIEW');
  const proposals = new Map(pages.flatMap(proposeInstitutionFacts).map(proposal => [proposal.proposalId, proposal]));
  const seen = new Set<string>();
  const facts = parsed.data.accepted.map(review => {
    if (seen.has(review.proposal_id)) throw new InstitutionReviewError('DUPLICATE_REVIEW');
    seen.add(review.proposal_id);
    const proposal = proposals.get(review.proposal_id);
    if (!proposal) throw new InstitutionReviewError('UNKNOWN_PROPOSAL');
    const verifiedOn = review.reviewed_at;
    if (verifiedOn < new Date(proposal.evidence.retrievedAt).toISOString().slice(0, 10)) {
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
  const heads = accepted.filter((fact): fact is AcceptedHead => fact.type === 'holds office in' && fact.body === subject.id
    && fact.verification.verifiedOn <= asOf && (!fact.effectiveDate || fact.effectiveDate <= asOf)
    && (!fact.departureDate || asOf < fact.departureDate))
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
