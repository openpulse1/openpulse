import { z } from 'zod';
import { parliamentNameKey } from './parliament-roster';

export const parliamentStatement = {
  url: 'https://www.parliament.gov.za/news/ad-hoc-committee-receives-legal-input-following-minister-mchunus-response-findings',
  publisher: 'Parliament of the Republic of South Africa',
  title: 'Ad Hoc Committee Receives Legal Input Following Minister Mchunu’s Response on Findings',
  documentDate: '2026-12-09',
  passage: 'The Minister is currently suspended and on special leave.',
  locator: 'Parliament news statement of 9 December 2026, paragraph 2',
} as const;

/** The later statement supports suspension without changing the founder's review window. */
export const POLICE_OFFICE_REVIEW = {
  kind: 'founder_verified',
  reviewedBy: 'founder',
  verifiedOn: '2026-11-25',
  reverifiedOn: '2026-12-08',
  reviewDue: '2027-01-07',
  facts: [
    {
      personName: 'Senzo Mchunu',
      parliamentAuthorityId: '5861',
      office: 'Minister of Police',
      status: 'suspended',
      effectiveDate: null,
      departureDate: null,
      supportingDocument: {
        publisher: parliamentStatement.publisher,
        title: parliamentStatement.title,
        publicationDate: parliamentStatement.documentDate,
        url: parliamentStatement.url,
        originalSha256: 'ca228d49b314b2613a9df6aa980e4b7e309bd1a81578420ba651ad3ddc0397fb',
        locator: parliamentStatement.locator,
        passage: parliamentStatement.passage,
      },
    },
    {
      personName: 'Firoz Cachalia',
      parliamentAuthorityId: null,
      office: 'Acting Minister of Police',
      status: 'acting',
      effectiveDate: null,
      departureDate: null,
      supportingDocument: null,
    },
  ],
} as const;

const asOfDate = z.iso.date();

/** Resolve a current query against the reviewed snapshot. The article's role
 * wording cannot override a named person's verified status. Once review is
 * due, the match carries its last verified status as historical evidence. */
export function resolveCurrentPoliceOffice(query: { asOf: string; personName?: string }) {
  const { asOf, personName } = query;
  const { facts, ...verification } = POLICE_OFFICE_REVIEW;
  if (!asOfDate.safeParse(asOf).success || asOf < verification.verifiedOn) return null;

  const match = facts.find(fact => personName === undefined
    ? fact.status === 'acting'
    : parliamentNameKey(fact.personName) === parliamentNameKey(personName));
  if (!match) return null;
  if (asOf >= verification.reviewDue) {
    return { ...match, verification, status: 'review_due' as const, lastVerifiedStatus: match.status };
  }
  return { ...match, verification };
}
