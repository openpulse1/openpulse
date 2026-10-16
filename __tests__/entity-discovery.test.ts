import { describe, expect, it, vi } from 'vitest';
import { allocateMention, authorityKey, sha256, stableJson, verifiedProfileProjection, verifyRegister,
  type CollectionReceipt, type ExistingIdentity, type PassageMention, type RegisterPolicy, type RegistryRecord, type RegistrySnapshot } from '@/lib/entities/discovery';
import { createObservation, stageObservations, type ObservationInput } from '@/lib/entities/observations';
import { loadVerifiedEntityEvidence, type IdentitySource } from '@/lib/entities/evidence';

const now = Date.parse('2026-10-12T00:00:00Z');
const policy: RegisterPolicy = { registerId: 'test-legislature', origin: 'https://register.example', pathPrefix: '/members',
  parserVersion: 'members-v1', maxAgeDays: 7, allowedTypes: ['person'], enabled: true };

function span(text: string, value: string) {
  const offset = text.indexOf(value);
  const start = Array.from(text.slice(0, offset)).length;
  return { start, end: start + Array.from(value).length, text: value };
}

function record(id = 'member-1', name = 'Lindiwe Mokoena'): RegistryRecord {
  const from = '2026-06-01T00:00:00Z';
  const text = `😀 ${id} | ${name} | Member | Provincial Legislature | Western Cape | ${from}`;
  return { recordId: id, authorityId: id, name, type: 'person', recordText: text,
    nameEvidence: span(text, name), authorityIdEvidence: span(text, id),
    role: { title: 'Member', body: 'Provincial Legislature', jurisdiction: 'Western Cape', validFrom: from, validTo: null,
      titleEvidence: span(text, 'Member'), bodyEvidence: span(text, 'Provincial Legislature'),
      jurisdictionEvidence: span(text, 'Western Cape'), validFromEvidence: span(text, from), validToEvidence: null } };
}

function snapshot(records = [record()]): RegistrySnapshot {
  return { registerId: policy.registerId, sourceUrl: 'https://register.example/members/current', sourceSha256: 'a'.repeat(64),
    retrievedAt: '2026-10-11T10:00:00Z', asOf: '2026-10-11T00:00:00Z', parserVersion: policy.parserVersion, records };
}

function receipt(source: RegistrySnapshot): CollectionReceipt {
  return { registerId: source.registerId, sourceUrl: source.sourceUrl, sourceSha256: source.sourceSha256,
    snapshotSha256: sha256(stableJson(source)), retrievedAt: source.retrievedAt, asOf: source.asOf, revoked: false };
}

function verified() {
  const source = snapshot();
  const profile = verifiedProfileProjection(source, policy, receipt(source), [], 'member-1', now);
  if (!profile) throw new Error('FIXTURE_VERIFICATION_FAILED');
  return profile;
}

function mention(text = 'Lindiwe Mokoena spoke in the Provincial Legislature in Western Cape.'): PassageMention {
  return { text, contentSha256: sha256(text), name: span(text, 'Lindiwe Mokoena'),
    context: { start: 0, end: Array.from(text).length }, publishedAt: '2026-10-11T12:00:00Z' };
}

describe('official identity verification', () => {
  it('automatically accepts a complete receipt-bound record without a per-person review flag', () => {
    expect(verified()).toMatchObject({ name: 'Lindiwe Mokoena', existingEntityId: null,
      identityKey: authorityKey(policy.registerId, 'member-1') });
  });

  it.each([
    ['disabled connector', { ...policy, enabled: false }, 'source_not_enabled'],
    ['wrong parser', { ...policy, parserVersion: 'other' }, 'parser_not_approved'],
    ['wrong host', { ...policy, origin: 'https://another.example' }, 'source_url_not_approved'],
    ['wrong path', { ...policy, pathPrefix: '/other' }, 'source_url_not_approved'],
    ['unapproved type', { ...policy, allowedTypes: [] }, 'entity_type_not_approved'],
  ] as const)('defers %s', (_label, config, reason) => {
    const source = snapshot();
    expect(verifyRegister(source, { ...config, allowedTypes: [...config.allowedTypes] }, receipt(source), [], now)[0].reason).toBe(reason);
  });

  it('refuses edited evidence even if a source calls itself official', () => {
    const source = snapshot();
    const original = receipt(source);
    source.records[0].name = 'Another Person';
    expect(verifyRegister(source, policy, original, [], now)[0].reason).toBe('collection_receipt_mismatch');
  });

  it('validates record spans independently of the snapshot receipt', () => {
    const source = snapshot();
    source.records[0].nameEvidence.start++;
    expect(verifyRegister(source, policy, receipt(source), [], now)[0].reason).toBe('record_evidence_mismatch');
  });

  it('requires evidence for the effective date', () => {
    const source = snapshot();
    source.records[0].role!.validFrom = '2020-01-01T00:00:00Z';
    expect(verifyRegister(source, policy, receipt(source), [], now)[0].reason).toBe('record_evidence_mismatch');
  });

  it('does not refresh old information merely because it was fetched today', () => {
    const source = snapshot();
    source.asOf = '2026-06-02T00:00:00Z';
    expect(verifyRegister(source, policy, receipt(source), [], now)[0].reason).toBe('source_stale_or_future_dated');
  });

  it('rejects future collection dates and revoked receipts', () => {
    const source = snapshot();
    expect(verifyRegister(source, policy, receipt(source), [], now - 10 * 86_400_000)[0].state).toBe('deferred');
    expect(verifiedProfileProjection(source, policy, { ...receipt(source), revoked: true }, [], 'member-1', now)).toBeNull();
  });

  it('rejects path-prefix spoofing', () => {
    const source = { ...snapshot(), sourceUrl: 'https://register.example/members-fake/current' };
    expect(verifyRegister(source, policy, receipt(source), [], now)[0].reason).toBe('source_url_not_approved');
  });

  it('does not merge an existing identity by name alone', () => {
    const source = snapshot();
    const existing: ExistingIdentity[] = [{ id: 'existing', name: 'Lindiwe Mokoena', type: 'person', authorityKeys: [] }];
    expect(verifyRegister(source, policy, receipt(source), existing, now)[0].reason).toBe('existing_name_requires_resolution');
    existing[0].authorityKeys = [authorityKey(policy.registerId, 'member-1')];
    expect(verifyRegister(source, policy, receipt(source), existing, now)[0].profile?.existingEntityId).toBe('existing');
  });

  it('defers duplicated authority identifiers instead of selecting by order', () => {
    const source = snapshot([record(), { ...record(), recordId: 'second' }]);
    expect(verifyRegister(source, policy, receipt(source), [], now).every(row => row.reason === 'duplicate_register_identity')).toBe(true);
  });

  it('can represent different people with the same name without merging them', () => {
    const source = snapshot([record('one'), record('two')]);
    const decisions = verifyRegister(source, policy, receipt(source), [], now);
    expect(decisions.every(row => row.state === 'verified')).toBe(true);
    expect(new Set(decisions.map(row => row.profile?.identityKey)).size).toBe(2);
  });

  it('ignores no untrusted certainty flag: unexpected fields fail parsing', () => {
    const source = snapshot();
    expect(() => verifyRegister({ ...source, verified: true }, policy, receipt(source), [], now)).toThrow();
  });
});

describe('passage allocation', () => {
  it('requires a separate evidence and local-context check', () => {
    expect(allocateMention([verified()], mention(), now).state).toBe('allocated');
    expect(allocateMention([verified()], mention('Lindiwe Mokoena spoke.'), now).state).toBe('deferred');
  });
  it('does not allocate a same-name collision', () => {
    const first = verified();
    expect(allocateMention([first, { ...first, identityKey: 'b'.repeat(64) }], mention(), now).reason).toBe('ambiguous_identity');
  });
  it('does not use roles outside their historical period', () => {
    expect(allocateMention([verified()], { ...mention(), publishedAt: '2020-01-01T00:00:00Z' }, now).state).toBe('deferred');
  });
  it('rejects altered passages and incorrect offsets', () => {
    expect(allocateMention([verified()], { ...mention(), contentSha256: 'b'.repeat(64) }, now).reason).toBe('passage_evidence_mismatch');
    const row = mention(); row.name.start = -1;
    expect(allocateMention([verified()], row, now).state).toBe('deferred');
  });
  it('refuses expired identity evidence', () => {
    expect(allocateMention([verified()], mention(), now + 10 * 86_400_000).state).toBe('deferred');
  });
  it('does not take distant document context as evidence', () => {
    const row = mention(); row.context.end += 10_000;
    expect(allocateMention([verified()], row, now).reason).toBe('invalid_local_context');
  });
  it('does not allocate an institution named after a person to the person', () => {
    const row = mention('Lindiwe Mokoena Municipality visited the Provincial Legislature in Western Cape.');
    expect(allocateMention([verified()], row, now).reason).toBe('place_or_organization_reference');
  });
});

function observation(): ObservationInput {
  const text = '😀 Lindiwe Mokoena spoke.';
  return { sourceIdentity: 'report-1', sourceRecordId: 'row-1', sourceUrl: 'https://example.org/report', sourceClass: 'document', sourceSha256: 'c'.repeat(64),
    contentSha256: sha256(text), text, name: 'Lindiwe Mokoena', start: 2, end: 17,
    pageStart: 1, pageEnd: 1, publishedAt: null, extractionVersion: 'fixture-v1' };
}

describe('internal observation capture', () => {
  it('preserves Unicode offsets and idempotent identity without claiming a person exists', () => {
    const row = createObservation(observation());
    expect(createObservation(observation())).toEqual(row);
    expect(row.clientVisible).toBe(false);
    expect(row.state).toBe('unresolved');
    expect(createObservation({ ...observation(), sourceIdentity: 'report-2' }).id).not.toBe(row.id);
    expect(createObservation({ ...observation(), sourceRecordId: 'row-2' }).id).not.toBe(row.id);
  });
  it('rejects hallucinated names, invalid pages and credential-bearing URLs', () => {
    expect(() => createObservation({ ...observation(), name: 'Other Person' })).toThrow('OBSERVATION_EVIDENCE_MISMATCH');
    expect(() => createObservation({ ...observation(), pageEnd: null })).toThrow('INVALID_PAGE_RANGE');
    expect(() => createObservation({ ...observation(), sourceUrl: 'https://secret@example.org/' })).toThrow('INVALID_SOURCE_URL');
  });
  it('does not accept caller-selected visibility or existing entity ids', () => {
    expect(() => createObservation({ ...observation(), clientVisible: true })).toThrow();
    expect(() => createObservation({ ...observation(), entityId: 'existing' })).toThrow();
  });
  it('checks staging receipts instead of claiming success on an incomplete batch', async () => {
    const rpc = vi.fn().mockResolvedValue({ data: { inserted: 0, unchanged: 0 }, error: null });
    await expect(stageObservations({ rpc }, [observation()])).rejects.toThrow('DISCOVERY_STAGING_COUNT_MISMATCH');
    rpc.mockResolvedValue({ data: { inserted: 1, unchanged: 0 }, error: null });
    expect(await stageObservations({ rpc }, [observation()])).toEqual({ inserted: 1, unchanged: 0 });
  });
});

describe('shared app and agent evidence', () => {
  function repository() {
    const data = snapshot();
    const source: IdentitySource = { snapshot: data, policy, receipt: receipt(data), existing: [], recordId: 'member-1' };
    return { source, loadIdentitySource: vi.fn().mockResolvedValue(source),
      loadIdentitySourcesForName: vi.fn().mockResolvedValue({ complete: true, sources: [source] }),
      loadPassageMentions: vi.fn().mockResolvedValue([{ sourceId: 'news-1', sourceUrl: 'https://example.org/article', sourceClass: 'news', page: null, mention: mention() }]) };
  }
  it('returns linked profile and passage evidence through one lookup', async () => {
    const result = await loadVerifiedEntityEvidence(repository(), verified().identityKey, now);
    expect(result?.profile.name).toBe('Lindiwe Mokoena');
    expect(result?.passages).toHaveLength(1);
    expect(result?.passages[0].text).toBe(mention().text);
    expect(result).not.toHaveProperty('candidates');
  });
  it('withholds a revoked identity before fetching any passage', async () => {
    const repo = repository(); repo.source.receipt.revoked = true;
    expect(await loadVerifiedEntityEvidence(repo, verified().identityKey, now)).toBeNull();
    expect(repo.loadPassageMentions).not.toHaveBeenCalled();
  });
  it('preserves source class and only supplies party statements for explicit positioning requests', async () => {
    const repo = repository();
    repo.loadPassageMentions.mockResolvedValue([{ sourceId: 'statement-1', sourceUrl: 'https://example.org/statement', sourceClass: 'party_statement', page: null, mention: mention() }]);
    expect((await loadVerifiedEntityEvidence(repo, verified().identityKey, now))?.passages).toEqual([]);
    const result = await loadVerifiedEntityEvidence(repo, verified().identityKey, now, 10, { includePartyStatements: true });
    expect(result?.passages[0]).toMatchObject({ sourceClass: 'party_statement', evidenceKind: 'mention' });
  });
  it('withholds allocations when the identity candidate set is incomplete', async () => {
    const repo = repository(); repo.loadIdentitySourcesForName.mockResolvedValue({ complete: false, sources: [] });
    expect((await loadVerifiedEntityEvidence(repo, verified().identityKey, now))?.passages).toEqual([]);
    expect(repo.loadPassageMentions).not.toHaveBeenCalled();
  });
  it('checks other same-name identities before exposing a passage', async () => {
    const repo = repository();
    const other = snapshot([record('member-2')]);
    repo.loadIdentitySourcesForName.mockResolvedValue({ complete: true, sources: [repo.source,
      { ...repo.source, snapshot: other, receipt: receipt(other), recordId: 'member-2' }] });
    expect((await loadVerifiedEntityEvidence(repo, verified().identityKey, now))?.passages).toEqual([]);
  });
  it('does not discard a stale same-name competitor and then claim certainty', async () => {
    const repo = repository();
    const other = snapshot([record('member-2')]);
    repo.loadIdentitySourcesForName.mockResolvedValue({ complete: true, sources: [repo.source,
      { ...repo.source, snapshot: other, receipt: { ...receipt(other), revoked: true }, recordId: 'member-2' }] });
    expect((await loadVerifiedEntityEvidence(repo, verified().identityKey, now))?.passages).toEqual([]);
    expect(repo.loadPassageMentions).not.toHaveBeenCalled();
  });
});
