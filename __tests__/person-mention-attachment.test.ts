import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { allocateMention, personMentionAttachment, sha256, type VerifiedProfile } from '@/lib/entities/discovery';
import { resolveQueryIdentityRows, type OwnerResolution } from '@/lib/entities/repository';
// Owner resolution is structured; these cases all resolve, with or without a profile.
const resolved = (profile: VerifiedProfile | null | undefined): OwnerResolution => ({ state: 'resolved', profile: profile ?? null });
import { personIdentityKey } from '@/lib/entities/person-identity';
import { projectIdentitySource } from '@/lib/entities/identity-source';
import { personIdentityFixture } from './fixtures/person-identities/cases';
import { ATTACHMENT_CASES } from './fixtures/person-mention-attachment-cases';

function boundProfile() {
  const fixture = personIdentityFixture();
  fixture.source.existing[0].authorityKeys = [personIdentityKey(fixture.id)];
  return { fixture, profile: projectIdentitySource(fixture.source, fixture.now)! };
}
function mentionAt(text: string, name: string, occurrence = 0) {
  let index = -1;
  for (let seen = 0; seen <= occurrence; seen++) index = text.indexOf(name, index + 1);
  if (index < 0) throw new Error('name not in text');
  const start = Array.from(text.slice(0, index)).length;
  return { text, contentSha256: sha256(text), name: { text: name, start, end: start + Array.from(name).length },
    context: { start: 0, end: Array.from(text).length }, publishedAt: '2020-01-01T00:00:00Z' };
}

describe('person mention attachment (adversarial)', () => {
  const { fixture, profile } = boundProfile();
  const decide = (text: string, name = fixture.name, occurrence = 0) =>
    allocateMention([profile], mentionAt(text, name, occurrence), fixture.now);

  it('defers the two reviewed wrong-person examples', () => {
    expect(decide('Jane Civic is not the RiverWatch organiser with that name.')).toMatchObject({ state: 'deferred', reason: 'person_context_conflict' });
    expect(decide('A teacher named Jane Civic retired this week after 30 years at Sunnyside Primary.\n\nRiverWatch volunteers cleared the canal on Saturday.'))
      .toMatchObject({ state: 'deferred' });
    expect(decide('A teacher named Jane Civic retired this week. RiverWatch volunteers cleared the canal on Saturday.').state).toBe('deferred');
  });
  it('attaches when a generic negation in the clause is about someone else, far from the name', () => {
    expect(decide('Jane Civic of RiverWatch said the council had not responded.')).toMatchObject({ state: 'allocated' });
    expect(decide('At the hearing, Sam Ndlovu sat with a guard whom RiverWatch chief Jane Civic alleged was a thief who was not employed.').state).toBe('allocated');
    expect(decide('Deputy Chair, Ms Ann Pillay, RiverWatch chair Jane Civic, and indeed I hope you will not leave early').state).toBe('allocated');
  });
  it('still defers a negation near the name or one that negates the confirming fact', () => {
    expect(decide('RiverWatch staff said Jane Civic was not there.').reason).toBe('person_context_conflict');
    expect(decide('Jane Civic, speaking at length at the hall on Monday, is not the RiverWatch organiser.').reason).toBe('person_context_conflict');
    expect(decide('Not Jane Civic of RiverWatch but her deputy spoke.').reason).toBe('person_context_conflict');
  });
  it('defers negation, contrast and namesake cues in the same sentence', () => {
    for (const text of [
      'Jane Civic, who is not affiliated with RiverWatch, spoke.',
      "Jane Civic isn't the RiverWatch organiser.",
      'Jane Civic never worked for RiverWatch.',
      'Unlike the RiverWatch organiser, Jane Civic supports the dam.',
      'Jane Civic (no relation to the RiverWatch founder) spoke.',
      'Jane Civic, a different person from the RiverWatch founder, spoke.',
      'Another Jane Civic joined RiverWatch.',
      'The other Jane Civic spoke at RiverWatch.',
      'A woman called Jane Civic attended a RiverWatch meeting.',
      'Jane Civic rather than the RiverWatch organiser was quoted.',
      'A parody account using the name Jane Civic posted about RiverWatch.',
    ]) expect(decide(text), text).toMatchObject({ state: 'deferred', reason: 'person_context_conflict' });
  });
  it('defers a namesake whose confirming fact is only in a separate paragraph or sentence', () => {
    expect(decide('Jane Civic opened a bakery in Durban.\n\nRiverWatch published its annual report.').reason).toBe('insufficient_identity_context');
    expect(decide('RiverWatch published its annual report. Jane Civic opened a bakery in Durban.').reason).toBe('insufficient_identity_context');
    expect(decide('RiverWatch published its report; Jane Civic opened a bakery.').reason).toBe('insufficient_identity_context');
  });
  it('defers every mention when the context disclaims a namesake anywhere', () => {
    expect(decide('Jane Civic of RiverWatch spoke on Monday. She shares a name with a Durban baker but is no relation.').reason)
      .toBe('person_context_conflict');
    expect(decide('Jane Civic, RiverWatch organiser, spoke. Her namesake runs a bakery.').reason).toBe('person_context_conflict');
  });
  it('still allocates a correct same-sentence confirming fact', () => {
    for (const text of [
      'Jane Civic leads RiverWatch.',
      'RiverWatch organiser Jane Civic said the canal was cleaner.',
      'The council met on Monday. Jane Civic of RiverWatch addressed residents.',
      'Ms. Jane Civic heads RiverWatch.',
      'Jane Civic, the RiverWatch organiser, addressed residents.',
      'Jane Civic is a senior RiverWatch member.',
    ]) expect(decide(text), text).toMatchObject({ state: 'allocated', reason: 'source_verified_person_context' });
  });
  it('requires the anchor to be attached to this person, not merely present in the clause', () => {
    for (const text of [
      'Jane Civic, who founded RiverWatch, addressed residents.',
      'Jane Civic told St. John residents about RiverWatch.',
      'Jane Civic interviewed RiverWatch organiser John Smith.',
      'RiverWatch organiser John Smith and Jane Civic spoke.',
      'The Durban baker Jane Civic discussed RiverWatch.',
    ]) expect(decide(text), text).toMatchObject({ state: 'deferred', reason: 'insufficient_identity_context' });
    for (const text of [
      'Jane Civic, a Durban baker, interviewed RiverWatch organiser John Smith.',
      'RiverWatch organiser Jane Civic, a Durban baker, spoke.',
      'The Durban baker Jane Civic, speaking to reporters after the hearing, has no affiliation whatsoever with the RiverWatch organisation.',
    ]) expect(decide(text), text).toMatchObject({ state: 'deferred', reason: 'person_context_conflict' });
  });
  it('treats only the mention clause, not the whole text, as confirmation for repeated names', () => {
    const text = 'Jane Civic of RiverWatch spoke. Later, Jane Civic opened a bakery.';
    expect(decide(text, fixture.name, 0).state).toBe('allocated');
    expect(decide(text, fixture.name, 1).reason).toBe('insufficient_identity_context');
  });
  it('matches anchor case but never invents a diacritic or case-altered name', () => {
    expect(decide('Jane Civic chairs RIVERWATCH.').state).toBe('allocated');
    expect(decide('Jane Civíc discussed RiverWatch.', 'Jane Civíc').state).toBe('deferred');
    expect(decide('JANE CIVIC DISCUSSED RiverWatch.', 'JANE CIVIC').state).toBe('deferred');
  });
  it('never attaches through an action verb or a non-identity predicate (19 Nov review, finding 4)', () => {
    for (const text of ['Jane Civic sued RiverWatch on Monday.', 'Jane Civic criticised RiverWatch in court.',
      'Jane Civic met RiverWatch leaders.', 'Jane Civic, a farmer, sued RiverWatch.']) {
      expect(decide(text).state, text).toBe('deferred');
    }
    for (const text of ['Jane Civic, chair of RiverWatch, spoke.', 'Jane Civic heads RiverWatch.']) {
      expect(decide(text).state, text).toBe('allocated');
    }
  });
  it('does not let cue words inside the name itself cause a conflict', () => {
    expect(personMentionAttachment('Ann Nor of RiverWatch spoke.', 0, 7, ['RiverWatch'])).toBeNull();
  });
  it('agrees with every shared parity case', () => {
    for (const item of ATTACHMENT_CASES) {
      const start = Array.from(item.text.slice(0, item.text.indexOf(item.name))).length;
      expect(personMentionAttachment(item.text, start, start + Array.from(item.name).length, item.anchors), item.text).toBe(item.expected);
    }
  });
});

describe('same canonical entity across registers', () => {
  const now = Date.parse('2026-11-07T00:00:00Z');
  const entityId = '11111111-1111-4111-8111-111111111111';
  const text = 'National Assembly member Jane Civic of RiverWatch said the National budget was late.';
  const base = { name: 'Jane Civic', type: 'person' as const, expiresAt: '2027-01-01T00:00:00Z',
    evidence: { sourceUrl: 'https://example.test/r', sourceSha256: 'a'.repeat(64), snapshotSha256: 'a'.repeat(64), recordId: 'r', asOf: '2026-11-01T00:00:00Z', recordText: 'Jane Civic' } };
  const parliament: VerifiedProfile = { ...base, identityKey: 'f'.repeat(64), existingEntityId: entityId,
    role: { title: 'Member', body: 'National Assembly', jurisdiction: 'National', validFrom: '2024-06-01T00:00:00Z', validTo: null } };
  const person: VerifiedProfile = { ...base, identityKey: '1'.repeat(64), existingEntityId: entityId, role: null,
    personIdentity: { anchors: ['RiverWatch'], sources: [] } };
  const mention = { ...mentionAt(text, 'Jane Civic'), publishedAt: '2026-11-02T00:00:00Z' };

  it('resolves a Parliament binding plus a general-person binding of one entities.id to one identity', () => {
    const decision = allocateMention([person, parliament], mention, now);
    expect(decision).toEqual({ state: 'allocated', reason: 'name_and_dated_local_context', identityKey: parliament.identityKey,
      boundIdentityKeys: [parliament.identityKey, person.identityKey] });
    expect(allocateMention([parliament, person], mention, now)).toEqual(decision);
  });
  it('keeps two different entities with the same name ambiguous', () => {
    const other = { ...person, existingEntityId: '22222222-2222-4222-8222-222222222222' };
    expect(allocateMention([parliament, other], mention, now).reason).toBe('ambiguous_identity');
    expect(allocateMention([parliament, { ...person, existingEntityId: null }], mention, now).reason).toBe('ambiguous_identity');
  });
  it('lets a person conflict cue defer even when the dated register would match', () => {
    const conflicted = { ...mentionAt('National Assembly member Jane Civic is not the RiverWatch founder, the National office said.', 'Jane Civic'),
      publishedAt: '2026-11-02T00:00:00Z' };
    expect(allocateMention([parliament, person], conflicted, now).reason).toBe('person_context_conflict');
  });
});

describe('person evidence validator migration', () => {
  const read = (name: string) => readFileSync(join(__dirname, '../supabase/migrations', name), 'utf8');
  const body = (sql: string) => sql.slice(sql.indexOf('function public.validate_person_evidence_connection(p jsonb)'),
    sql.indexOf('$$;', sql.indexOf('function public.validate_person_evidence_connection(p jsonb)')) + 3);
  it('is an exact copy of the latest definition except the document-wide anchor check', () => {
    const original = body(read('20261017010000_general_person_identity_evidence.sql'));
    const redefined = body(read('20261107120000_entity_identity_allocation.sql'));
    const oldCheck = `    or not exists(select 1 from jsonb_array_elements(r#>'{review,anchors}') a
      where position(' '||public.entity_connection_name(a->>'value')||' ' in ' '||public.entity_connection_name(o->>'text')||' ')>0)
`;
    const newCheck = `    or public.person_mention_attachment(o->>'text',first_char,last_char,
      array(select a->>'value' from jsonb_array_elements(r#>'{review,anchors}') a)) is not null
`;
    expect(original).toContain(oldCheck);
    expect(redefined).toBe(original.replace(oldCheck, newCheck));
  });
});

describe('query identity resolution by permanent entity id', () => {
  const entity = '11111111-1111-4111-8111-111111111111', other = '22222222-2222-4222-8222-222222222222';
  const row = (key: string, name = 'jane civic') => ({ identity_key: key.repeat(64), normalized_name: name });
  const profile = (key: string, existingEntityId: string | null, role: boolean) => ({ identityKey: key.repeat(64), existingEntityId,
    role: role ? { title: 'Member', body: 'National Assembly', jurisdiction: 'National', validFrom: '2024-06-01T00:00:00Z', validTo: null } : null } as VerifiedProfile);
  it('keeps both bindings of one entity, official dated-role register first', async () => {
    const owners: Record<string, VerifiedProfile> = { ['1'.repeat(64)]: profile('1', entity, false), ['f'.repeat(64)]: profile('f', entity, true) };
    const { rows } = await resolveQueryIdentityRows([row('1'), row('f'), row('a', 'other name')], async item => resolved(owners[item.identity_key]));
    expect(rows.map(item => item.identity_key)).toEqual(['f'.repeat(64), '1'.repeat(64), 'a'.repeat(64)]);
  });
  it('keeps two different entities with the same name ambiguous', async () => {
    const owners: Record<string, VerifiedProfile> = { ['1'.repeat(64)]: profile('1', entity, false), ['f'.repeat(64)]: profile('f', other, true) };
    expect((await resolveQueryIdentityRows([row('1'), row('f')], async item => resolved(owners[item.identity_key]))).rows).toEqual([]);
  });
  it('fails closed when any owner is unprovable or projects a different key', async () => {
    expect((await resolveQueryIdentityRows([row('1'), row('f')], async item => resolved(item.identity_key === '1'.repeat(64) ? profile('1', entity, false) : null))).rows).toEqual([]);
    expect((await resolveQueryIdentityRows([row('1'), row('f')], async () => resolved(profile('1', entity, false)))).rows).toEqual([]);
    expect((await resolveQueryIdentityRows([row('1'), row('f')], async item => resolved({ ...profile(item.identity_key[0], null, false) }))).rows).toEqual([]);
  });
  it('does not read owners for a name with a single binding', async () => {
    let reads = 0;
    expect((await resolveQueryIdentityRows([row('1')], async () => { reads++; return resolved(null); })).rows).toEqual([row('1')]);
    expect(reads).toBe(0);
  });
});

describe('identity denial phrased as "not the same"', () => {
  it('defers when the clause says the person was not the same one, far from the name', () => {
    const text = 'Lerato Banda, who spoke at Harbour Watch on Monday at some length, was later shown not to be the same organiser.';
    const start = text.indexOf('Lerato'), end = start + Array.from('Lerato Banda').length;
    expect(personMentionAttachment(text, start, end, ['Harbour Watch'])).toBe('person_context_conflict');
  });
  it('still attaches when the clause confirms the anchor and says nothing about identity', () => {
    const text = 'Harbour Watch organiser Lerato Banda said the same rules applied to every member.';
    const start = text.indexOf('Lerato'), end = start + Array.from('Lerato Banda').length;
    expect(personMentionAttachment(text, start, end, ['Harbour Watch'])).toBeNull();
  });
});

