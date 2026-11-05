import { sha256 } from '@/lib/entities/discovery';
import { assessRetainedPersonEvidence, type PersonResearchEntity, type PersonResearchSource } from '@/lib/entities/person-research';
import { personPublisherPolicy, preparePersonIdentityArchive, type PersonIdentityArchive, type PersonCanonical } from '@/lib/entities/person-identity';
import { buildPersonCollection, PERSON_POLICY } from '@/lib/entities/connectors/people';
import type { IdentitySource } from '@/lib/entities/evidence';

/** Synthetic source controls; these URLs are never fetched or presented as real profiles. */
export function personIdentityFixture(now = Date.now(), expected: PersonCanonical | null = null) {
  const id = expected?.id ?? '11111111-1111-4111-8111-111111111111', name = 'Jane Civic', collected = new Date(now - 60000).toISOString();
  const quotes = ['Jane Civic works with RiverWatch on community water monitoring.',
    'RiverWatch lists Jane Civic among its community organisers.',
    'Independent reporting interviewed Jane Civic about RiverWatch and water monitoring.'];
  const urls = ['https://www.tni.org/en/profile/synthetic-jane-civic', 'https://watercan.org.za/people/synthetic-jane-civic',
    'https://groundup.org.za/article/synthetic-jane-civic/'];
  const sources = quotes.map((quote, index) => {
    const raw = `<html><body><p>${quote}</p></body></html>`, policy = personPublisherPolicy(urls[index])!;
    const source: PersonResearchSource = { source_id: 'source-' + index, requested_url: urls[index], final_url: urls[index],
      publisher: ['TNI', 'WaterCAN', 'GroundUp'][index], editorial_group: policy.editorialGroup, source_class: policy.sourceClass,
      title: 'Synthetic source control', collected_at: collected, published_at: null, http_status: 200, content_type: 'text/html',
      raw_path: index + '.html', raw_sha256: sha256(raw), text_path: index + '.txt', text_sha256: sha256(quote) };
    return { source, raw, text: quote };
  });
  const entity: PersonResearchEntity = { canonical_id: null, candidate_id: sha256('synthetic-person-candidate'), canonical_name: name,
    disposition: 'supported', authority: null, checks: sources.map(({ source }, index) => ({ source_id: source.source_id,
      purpose: 'identity', passages: [{ quote: quotes[index] }] })), claims: [{ kind: 'identity', value: name,
      valid_from: null, valid_to: null, source_ids: sources.map(({ source }) => source.source_id) }], notes: [], gaps: ['No office or legal-status claim.'] };
  const assessment = assessRetainedPersonEvidence(entity, sources, now);
  const archive: PersonIdentityArchive = { version: 'person-identity-archive-v1', people: [{ entity, sources,
    review: { candidateSha256: assessment.candidateSha256, canonicalId: id, expected, decision: 'accept_identity',
      anchors: [{ value: 'RiverWatch', sourceIds: sources.map(({ source }) => source.source_id) }], reviewedAt: new Date(now - 1000).toISOString(),
      rationale: 'The complete names and named civic initiative correspond across the three synthetic source controls.' } }] };
  preparePersonIdentityArchive(archive, expected ? [expected] : [], now);
  const collection = buildPersonCollection(archive, now);
  const source: IdentitySource = { snapshot: collection.snapshot, receipt: collection.receipt, policy: PERSON_POLICY,
    personCollection: collection, recordId: id, existing: [{ id, name, type: 'person', authorityKeys: [] }] };
  return { archive, collection, source, id, name, quotes, now };
}
