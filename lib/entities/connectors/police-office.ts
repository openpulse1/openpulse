import { z } from 'zod';
import { parliamentNameKey } from './parliament-roster';

/** A current-status review. The commission passage establishes the earlier leave
 * description. The founder verified both statuses on 25 November and re-verified them,
 * unchanged, on 8 December 2026; the review falls due 30 days after the latest check. */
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
        publisher: 'Madlanga Commission',
        title: 'Madlanga-Commission_Media-Advisory_Mchunu-Testimony',
        publicationDate: '2025-12-01',
        url: 'https://criminaljusticecommission.org.za/media',
        originalSha256: '9aa3b9d802ddd61e715032104e2e909e35871e2a8c823750f23c0040e2ae50a1',
        physicalPage: 1,
        passage: 'Mr Senzo Mchunu, the Minister of Police who is\non a leave of absence',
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
