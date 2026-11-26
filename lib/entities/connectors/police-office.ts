import { parliamentNameKey } from './parliament-roster';

/** A current-status review. The commission passage establishes the earlier leave
 * description. The founder verified both statuses on the review date. */
export const POLICE_OFFICE_REVIEW = {
  kind: 'founder_verified',
  reviewedBy: 'founder',
  verifiedOn: '2026-11-25',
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

/** Resolve a current query against the reviewed snapshot. The article's role
 * wording cannot override a named person's verified status. Historical terms
 * still need separately verified term boundaries. */
export function resolveCurrentPoliceOffice(query: { asOf: string; personName?: string }) {
  if (query.asOf !== POLICE_OFFICE_REVIEW.verifiedOn) return null;
  const { personName } = query;
  const { facts, ...verification } = POLICE_OFFICE_REVIEW;
  const match = facts.find(fact => personName === undefined
    ? fact.status === 'acting'
    : parliamentNameKey(fact.personName) === parliamentNameKey(personName));
  return match ? { ...match, verification } : null;
}
