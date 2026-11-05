import { ORGANIZATION_REGISTER_ID, projectOrganizationSource } from './connectors/organizations';
import { INSTITUTION_REGISTER_ID, projectInstitutionSource } from './connectors/institutions';
import { verifiedProfileProjection, type VerifiedProfile } from './discovery';
import type { IdentitySource } from './evidence';
import { PERSON_REGISTER_ID, projectPersonSource } from './connectors/people';

const issued = new WeakMap<IdentitySource, { profile: VerifiedProfile; notBefore: number }>();

function freeze<T>(value: T): T {
  if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
}

/** Called after current repository reads. Immutable request-local inputs can reuse their full register check. */
export function immutableIdentitySource(input: IdentitySource, now: number): IdentitySource {
  const source = freeze({ ...structuredClone({ ...input, institutionCollection: undefined, organizationCollection: undefined, personCollection: undefined }),
    ...(input.personCollection ? { personCollection: input.personCollection } : {}),
    ...(input.organizationCollection ? { organizationCollection: input.organizationCollection } : {}), ...(input.institutionCollection ? { institutionCollection: input.institutionCollection } : {}) });
  const profile = projectIdentitySource(source, now);
  if (profile) issued.set(source, { profile: freeze(profile),
    notBefore: Math.max(Date.parse(source.receipt.retrievedAt), Date.parse(source.receipt.asOf)) });
  return source;
}

/** Unissued objects and deserialized rows always undergo the full verifier. No caller flag skips it. */
export function projectIdentitySource(source: IdentitySource, now: number): VerifiedProfile | null {
  const previous = issued.get(source);
  if (previous && now >= previous.notBefore && now < Date.parse(previous.profile.expiresAt)) return previous.profile;
  if (source.policy.registerId === PERSON_REGISTER_ID) return projectPersonSource(source, now);
  return (source.policy.registerId === ORGANIZATION_REGISTER_ID ? projectOrganizationSource(source, now) : source.policy.registerId === INSTITUTION_REGISTER_ID ? projectInstitutionSource(source, now) : verifiedProfileProjection(source.snapshot, source.policy, source.receipt, source.existing, source.recordId, now));
}
