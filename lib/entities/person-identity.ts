import { z } from 'zod';
import { normalizeEntityName } from '@/lib/ai/entity-name-matcher';
import { authorityKey, sha256, stableJson } from './discovery';
import { assessRetainedPersonEvidence, personResearchEntitySchema, personResearchSourceSchema } from './person-research';

export const PERSON_REGISTER_ID = 'za-verified-people';
export const PERSON_MAX_AGE_DAYS = 7;
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
export const personPublicationRevisionSchema = z.string().regex(/^[1-9]\d{0,18}$/u)
  .refine(value => BigInt(value) <= BigInt('9223372036854775807'));
const canonicalSchema = z.object({ id: z.uuid(), name: z.string().min(3).max(256), type: z.string(),
  metadata: z.record(z.string(), z.unknown()).nullable() }).strict();
const anchorSchema = z.object({ value: z.string().trim().min(5).max(120), sourceIds: z.array(z.string()).min(2).max(10) }).strict();
const reviewSchema = z.object({ candidateSha256: digest, decision: z.literal('accept_identity'),
  canonicalId: z.uuid(), expected: canonicalSchema.nullable(),
  anchors: z.array(anchorSchema).min(1).max(5),
  aliases: z.array(z.object({ value: z.string().trim().min(3).max(256),
    sourceIds: z.array(z.string()).min(2).max(10) }).strict()).max(10).optional(),
  distinctFrom: z.array(canonicalSchema).max(50).optional(),
  expectedPublicationRevision: personPublicationRevisionSchema.nullable().optional(),
  reviewedAt: z.iso.datetime({ offset: true }), rationale: z.string().trim().min(20).max(2000),
}).strict();
const retainedSourceSchema = z.object({ source: personResearchSourceSchema, raw: z.string().max(2_000_000), text: z.string().max(2_000_000) }).strict();
export const personArchiveSchema = z.object({ version: z.literal('person-identity-archive-v1'),
  people: z.array(z.object({ entity: personResearchEntitySchema, sources: z.array(retainedSourceSchema).min(3).max(10),
    review: reviewSchema }).strict()).min(1).max(50),
}).strict();
export type PersonIdentityArchive = z.infer<typeof personArchiveSchema>;
export type PersonIdentityReview = z.infer<typeof reviewSchema>;
export type PersonCanonical = z.infer<typeof canonicalSchema>;

/** Publisher ownership is server policy, independent of research-supplied labels. */
export function personPublisherPolicy(url: string): { editorialGroup: string; sourceClass: 'official' | 'organization_primary' | 'reputable_secondary' } | null {
  const host = new URL(url).hostname.toLowerCase().replace(/^www\./u, '');
  if (host === 'gov.za' || host.endsWith('.gov.za')) return { editorialGroup: 'South African government', sourceClass: 'official' };
  const primary: Record<string, string> = { 'tni.org': 'Transnational Institute', 'outa.co.za': 'OUTA', 'watercan.org.za': 'OUTA',
    'numsa.org.za': 'NUMSA', 'deonmeyer.com': 'Deon Meyer', 'groveatlantic.com': 'Grove Atlantic',
    'ohchr.org': 'United Nations', 'springboks.rugby': 'SA Rugby', 'pa.org.za': 'PMG' };
  const secondary: Record<string, string> = { 'dailymaverick.co.za': 'Daily Maverick', 'theguardian.com': 'Guardian',
    'news24.com': 'Media24', 'snl24.com': 'Media24', 'citizen.co.za': 'Caxton', 'groundup.org.za': 'GroundUp',
    'timeslive.co.za': 'Arena', 'businessday.co.za': 'Arena', 'sowetan.co.za': 'Arena',
    'iol.co.za': 'Independent Media', 'sabcnews.com': 'SABC', 'enca.com': 'eMedia',
    'ewn.co.za': 'Primedia', 'mg.co.za': 'Mail and Guardian', 'skysports.com': 'Sky' };
  return primary[host] ? { editorialGroup: primary[host], sourceClass: 'organization_primary' }
    : secondary[host] ? { editorialGroup: secondary[host], sourceClass: 'reputable_secondary' } : null;
}
export function personPhrase(text: string, value: string): boolean {
  return ` ${normalizeEntityName(text)} `.includes(` ${normalizeEntityName(value)} `);
}
function canonicalForms(row: PersonCanonical): string[] {
  const metadata = row.metadata ?? {};
  return [row.name, ...(Array.isArray(metadata.aliases) ? metadata.aliases.filter((value): value is string => typeof value === 'string') : []),
    ...(typeof metadata.alias === 'string' ? [metadata.alias] : [])];
}

/** Binds an explicitly reviewed same-person decision to a complete current canonical census. */
export function preparePersonIdentityArchive(input: PersonIdentityArchive, census: PersonCanonical[], now = Date.now()): PersonIdentityArchive {
  const archive = verifyPersonIdentityArchive(input, now);
  const canonicals = census.map(row => canonicalSchema.parse(row));
  if (canonicals.length > 10000 || new Set(canonicals.map(row => row.id)).size !== canonicals.length) throw new Error('PERSON_CENSUS_INCOMPLETE');
  for (const person of archive.people) {
    const expected = canonicals.find(row => row.id === person.review.canonicalId) ?? null;
    if (stableJson(expected) !== stableJson(person.review.expected)) throw new Error('PERSON_CANONICAL_STATE_CHANGED');
    const forms = new Set([person.entity.canonical_name, ...reviewedPersonAliases(person)].map(normalizeEntityName));
    const conflicts = canonicals.filter(row => row.id !== person.review.canonicalId
      && canonicalForms(row).some(name => forms.has(normalizeEntityName(name))));
    const byId = (left: PersonCanonical, right: PersonCanonical) => left.id.localeCompare(right.id);
    if (stableJson([...conflicts].sort(byId)) !== stableJson([...(person.review.distinctFrom ?? [])].sort(byId))) {
      throw new Error('PERSON_NAME_REQUIRES_RESOLUTION');
    }
  }
  return archive;
}

/** Reconstruct all retained responses and correspondence. Roles, affiliations and legal claims stay internal. */
export function verifyPersonIdentityArchive(input: unknown, now = Date.now()): PersonIdentityArchive {
  if (!Number.isFinite(now) || Buffer.byteLength(stableJson(input)) > 12_000_000) throw new Error('PERSON_ARCHIVE_LIMIT');
  const archive = personArchiveSchema.parse(input);
  if (new Set(archive.people.map(row => row.review.canonicalId)).size !== archive.people.length
    || new Set(archive.people.map(row => normalizeEntityName(row.entity.canonical_name))).size !== archive.people.length) throw new Error('PERSON_DUPLICATE_IDENTITY');
  for (const person of archive.people) {
    const { entity, review, sources } = person;
    if (normalizeEntityName(entity.canonical_name).split(' ').length < 2) throw new Error('PERSON_FULL_NAME_REQUIRED');
    if (entity.canonical_id && entity.canonical_id !== review.canonicalId) throw new Error('PERSON_CANONICAL_ID_CHANGED');
    if (review.expected && (review.expected.id !== review.canonicalId || review.expected.name !== entity.canonical_name || review.expected.type !== 'person')) throw new Error('PERSON_CANONICAL_IDENTITY_CHANGED');
    if (Date.parse(review.reviewedAt) > now || sources.some(({ source }) => Date.parse(source.collected_at) > Date.parse(review.reviewedAt)
      || now - Date.parse(source.collected_at) >= PERSON_MAX_AGE_DAYS * 86400000)) throw new Error('PERSON_SOURCE_STALE_OR_FUTURE');
    for (const { source } of sources) {
      const policy = personPublisherPolicy(source.final_url);
      if (!policy || policy.editorialGroup !== source.editorial_group || policy.sourceClass !== source.source_class) throw new Error('PERSON_PUBLISHER_POLICY_REQUIRED');
    }
    const assessment = assessRetainedPersonEvidence(entity, sources, now);
    if (assessment.state !== 'ready_for_identity_review' || assessment.candidateSha256 !== review.candidateSha256) throw new Error('PERSON_RESEARCH_PROOF_REQUIRED');
    const checks = entity.checks.filter(check => check.purpose === 'identity');
    if (checks.length < 3 || new Set(checks.map(check => check.source_id)).size !== checks.length
      || checks.some(check => !check.passages.some(passage => personPhrase(passage.quote, entity.canonical_name)))) throw new Error('PERSON_IDENTITY_CHECKS_REQUIRED');
    for (const anchor of review.anchors) {
      if (new Set(anchor.sourceIds).size !== anchor.sourceIds.length
        || normalizeEntityName(anchor.value) === normalizeEntityName(entity.canonical_name)
        || ['south africa', 'government', 'minister', 'president', 'politician', 'witness', 'suspect', 'accused', 'journalist', 'activist'].includes(normalizeEntityName(anchor.value))
        || anchor.sourceIds.some(id => !checks.find(check => check.source_id === id)?.passages.some(passage =>
          personPhrase(passage.quote, anchor.value) && personPhrase(passage.quote, entity.canonical_name)))) throw new Error('PERSON_CORRESPONDENCE_PROOF_REQUIRED');
    }
    const aliases = review.aliases ?? [];
    if (new Set(aliases.map(alias => normalizeEntityName(alias.value))).size !== aliases.length) {
      throw new Error('PERSON_ALIAS_PROOF_REQUIRED');
    }
    for (const alias of aliases) {
      const supporting = alias.sourceIds.map(id => sources.find(input => input.source.source_id === id));
      if (normalizeEntityName(alias.value).split(' ').length < 2
        || normalizeEntityName(alias.value) === normalizeEntityName(entity.canonical_name)
        || new Set(alias.sourceIds).size !== alias.sourceIds.length
        || supporting.some(source => !source)
        || new Set(supporting.map(source => source!.source.editorial_group)).size < 2
        || alias.sourceIds.some(id => !checks.find(check => check.source_id === id)?.passages.some(passage =>
          personPhrase(passage.quote, alias.value) && personPhrase(passage.quote, entity.canonical_name)))) {
        throw new Error('PERSON_ALIAS_PROOF_REQUIRED');
      }
    }
    const distinct = review.distinctFrom ?? [];
    if (new Set(distinct.map(row => row.id)).size !== distinct.length
      || distinct.some(row => row.id === review.canonicalId || row.type !== 'person')) {
      throw new Error('PERSON_DISTINCT_REVIEW_REQUIRED');
    }
  }
  return archive;
}

/** These surfaces have retained correspondence evidence; canonical metadata alone is insufficient. */
export function reviewedPersonAliases(person: PersonIdentityArchive['people'][number]): string[] {
  return (person.review.aliases ?? []).map(alias => alias.value);
}

export function personIdentityKey(canonicalId: string): string { return authorityKey(PERSON_REGISTER_ID, 'person:' + z.uuid().parse(canonicalId)); }
export function personIdentityEvidence(person: PersonIdentityArchive['people'][number]) {
  return person.entity.checks.filter(check => check.purpose === 'identity').map(check => {
    const { source } = person.sources.find(input => input.source.source_id === check.source_id)!;
    return { sourceUrl: source.final_url, sourceSha256: source.raw_sha256, text: check.passages.map(passage => passage.quote).join('\n'),
      publisher: source.publisher, collectedAt: source.collected_at, publishedAt: source.published_at };
  });
}
export function personArchiveVersion(archive: PersonIdentityArchive): string { return sha256(stableJson(verifyPersonIdentityArchive(archive))); }
