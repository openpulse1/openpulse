import { readFileSync } from 'node:fs';
import { createClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { normalizeEntityName } from '@/lib/ai/entity-name-matcher';
import { sha256, stableJson } from '@/lib/entities/discovery';
import { buildEvidenceConnection, buildInstitutionEvidenceConnection, type AuthorityBinding, type EvidenceConnection } from '@/lib/entities/connections';
import { buildInstitutionRegisterCollection, institutionCollectionIdentities } from '@/lib/entities/connectors/institutions';
import { buildOrganizationCollection, organizationCollectionIdentities } from '@/lib/entities/connectors/organizations';
import { buildPersonCollection, PERSON_POLICY } from '@/lib/entities/connectors/people';
import { createConnectionRepository } from '@/lib/entities/connection-repository';
import { createRequestConnectionRepository } from '@/lib/entities/request-connection-repository';
import { scanCorpusBatch, scanCorpusPage } from '@/lib/entities/corpus-discovery';
import { loadVerifiedEntityEvidence } from '@/lib/entities/evidence';
import { projectIdentitySource } from '@/lib/entities/identity-source';
import { prepareInstitutionPublication } from '@/lib/entities/institution-publication';
import { captureManifestSchema, implementationHash, prepareInstitutionSourceArchive, type CanonicalEntity } from '@/lib/entities/non-parliament-evidence';
import { prepareOrganizationArchive, type OrganizationCapture } from '@/lib/entities/organization-source';
import { prepareOrganizationPublication } from '@/lib/entities/organization-publication';
import { personIdentityKey, preparePersonIdentityArchive, type PersonCanonical } from '@/lib/entities/person-identity';
import { preparePersonPublication } from '@/lib/entities/person-publication';
import { personReadinessSchema, personDiagnosticFromReadiness, PersonReadUnavailableError, PERSON_FAILURE_CODES, type PersonReadiness } from '@/lib/entities/person-readiness';
import { assessRetainedPersonEvidence } from '@/lib/entities/person-research';
import { createPublishedCorpusConnector } from '@/lib/entities/published-corpus-connections';
import { loadQueryReadSnapshot } from '@/lib/entities/query-read-snapshot';
import { createEntityEvidenceRepository } from '@/lib/entities/repository';
import { observeExtractedNames, type ObservationSource } from '@/lib/entities/surface-observations';
import { personIdentityFixture } from './fixtures/person-identities/cases';

const NOW = Date.parse('2026-10-16T07:00:00Z');
const ABSENT: PersonReadiness = { state: 'absent', revision: null, reason: null };
const READY: PersonReadiness = { state: 'ready', revision: '2', reason: null, acceptedCount: 2 };
const UNREVIEWED_ID = 'a8200000-0000-4000-8000-000000000001';
const LEGACY_ID = 'e8200000-0000-4000-8000-000000000002';
const STALE_ID = 'd8200000-0000-4000-8000-000000000002';
const STALE_AGE = 8 * 86400000;
interface Reference { identity_key: string; record_id: string; normalized_name: string; version_id: string }
interface Owner { id: string; name: string; type: string; authority_keys: string[] }
interface StoredConnection { id: string; body: EvidenceConnection; payload: ReturnType<typeof observeExtractedNames>[number]; published_at: string | null }

function reviewedPerson(id: string, name: string, alias: string, now = NOW) {
  const person = structuredClone(personIdentityFixture(now).archive.people[0]);
  const expected: PersonCanonical = { id, name, type: 'person', metadata: {} };
  person.entity.canonical_id = id;
  person.entity.canonical_name = name;
  person.entity.candidate_id = sha256('readiness-control:' + id);
  for (const [index, retained] of person.sources.entries()) {
    const text = retained.text.replaceAll('Jane Civic', name) + ` The same person is also identified as ${alias}.`;
    retained.text = text;
    retained.raw = `<html><body><p>${text}</p></body></html>`;
    retained.source.raw_sha256 = sha256(retained.raw);
    retained.source.text_sha256 = sha256(text);
    retained.source.requested_url += '-' + id;
    retained.source.final_url = retained.source.requested_url;
    person.entity.checks[index].passages = [{ quote: text }];
  }
  const sourceIds = person.sources.map(row => row.source.source_id);
  person.entity.claims = [{ kind: 'identity', value: name, valid_from: null, valid_to: null, source_ids: sourceIds }];
  person.review.canonicalId = id;
  person.review.expected = expected;
  person.review.aliases = [{ value: alias, sourceIds: sourceIds.slice(0, 2) }];
  person.review.candidateSha256 = assessRetainedPersonEvidence(person.entity, person.sources, now).candidateSha256;
  const archive = { version: 'person-identity-archive-v1' as const, people: [person] };
  preparePersonIdentityArchive(archive, [expected], now);
  return preparePersonPublication(buildPersonCollection(archive, now), now);
}

function personPassage(request: ReturnType<typeof reviewedPerson>, sourceId: string, now: number) {
  const binding = request.corrections[0].binding;
  // Grammar v2 attaches only through identity phrases; "spoke with" no longer identifies a person.
  const text = `${binding.evidence.name}, chair of RiverWatch, spoke about community water monitoring.`;
  const source: ObservationSource = { sourceIdentity: 'articles', sourceRecordId: sourceId, text, sourceSha256: sha256(text),
    sourceUrl: 'https://fixture.invalid/accepted-person-' + sourceId, sourceClass: 'news',
    publishedAt: new Date(now - 60000).toISOString(), pageStart: null, pageEnd: null };
  const observation = observeExtractedNames({ ...source, sourceRecordId: sourceId + ':0' }, [binding.evidence.name])[0];
  const identity = { snapshot: request.collection.snapshot, receipt: request.collection.receipt, policy: PERSON_POLICY,
    personCollection: request.collection, recordId: binding.evidence.recordId,
    existing: [{ id: binding.entityId, name: binding.evidence.name, type: 'person', authorityKeys: [binding.identityKey] }] };
  const connection = buildEvidenceConnection(observation, binding.identityKey, [identity], now);
  return { source, row: { id: connection.id, body: connection, payload: observation, published_at: connection.publishedAt } };
}

function retainedControls() {
  const base = '__tests__/fixtures/non-parliament-v2/';
  const census = JSON.parse(readFileSync(base + 'canonical-entities.json', 'utf8')) as CanonicalEntity[];
  const manifest = captureManifestSchema.parse(JSON.parse(readFileSync(base + 'captures.json', 'utf8')));
  const files: Record<string, string> = {};
  for (const source of manifest.sources) for (const file of [source.receipt_file, source.html_file]) {
    if (file) files[file] = readFileSync(base + file, 'utf8');
  }
  const institution = buildInstitutionRegisterCollection(prepareInstitutionSourceArchive(census, manifest, files, implementationHash(), NOW), NOW);
  const partyBase = '__tests__/fixtures/entity-appointment-proof/parliament-parties';
  const party: OrganizationCapture = { kind: 'parliament_parties',
    ...JSON.parse(readFileSync(partyBase + '.meta.json', 'utf8')) as Omit<OrganizationCapture, 'kind' | 'raw'>,
    raw: readFileSync(partyBase + '.html', 'utf8') };
  const raw = 'Official Name: Example Mining Ltd\nRegistration No: 2024/123456/07\nEnterprise Type: Private Company';
  const company: OrganizationCapture = { kind: 'cipc_record', raw, sourceSha256: sha256(raw),
    sourceUrl: 'https://www.cipc.co.za/fixture-record', retrievedAt: new Date(NOW - 60000).toISOString() };
  const organization = buildOrganizationCollection(prepareOrganizationArchive([party, company], census, NOW), NOW);
  const publications = [prepareInstitutionPublication(institution, NOW), prepareOrganizationPublication(organization, NOW)];
  const collections = new Map([institution, organization].map(collection => [collection.receipt.snapshotSha256, collection]));
  const bindings = publications.flatMap(publication => publication.corrections.map(correction => correction.binding));
  const identities = [...institutionCollectionIdentities(institution, NOW), ...organizationCollectionIdentities(organization, NOW)];
  const selected = ['Economic Freedom Fighters', 'Example Mining Ltd', 'National Prosecuting Authority'].map(name => {
    const identity = identities.find(row => row.name === name);
    if (!identity) throw new Error('NONPERSON_POSITIVE_CONTROL_MISSING:' + name);
    return identity;
  });
  const sources: ObservationSource[] = selected.map((identity, index) => {
    const text = `${identity.name} released a synthetic source control about the investigation.`;
    return { sourceIdentity: 'articles', sourceRecordId: `c8200000-0000-4000-8000-00000000000${index + 1}`,
      text, sourceSha256: sha256(text), sourceUrl: 'https://fixture.invalid/readiness-' + index, sourceClass: 'news',
      publishedAt: '2026-10-15T00:00:00Z', pageStart: null, pageEnd: null };
  });
  const connections: StoredConnection[] = selected.map((identity, index) => {
    const observation = observeExtractedNames({ ...sources[index], sourceRecordId: sources[index].sourceRecordId + ':0' }, [identity.name])[0];
    const binding = bindings.find(row => row.identityKey === identity.identityKey)!;
    const connection = buildInstitutionEvidenceConnection(observation, identity.identityKey, identities, binding.versionId, NOW);
    return { id: connection.id, body: connection, payload: observation, published_at: connection.publishedAt };
  });
  const people = [reviewedPerson('a8200000-0000-4000-8000-000000000002', 'Jane Civic', 'Jane River'),
    reviewedPerson('b8200000-0000-4000-8000-000000000002', 'John Civic', 'John River')];
  const stalePerson = reviewedPerson(STALE_ID, 'Zola Civic', 'Zola River', NOW - STALE_AGE);
  const legacyPerson = reviewedPerson(LEGACY_ID, 'Legacy Civic', 'Legacy River');
  const freshPassage = personPassage(people[0], 'f8200000-0000-4000-8000-000000000001', NOW);
  const stalePassage = personPassage(stalePerson, 'f8200000-0000-4000-8000-000000000002', NOW - STALE_AGE);
  const legacyPassage = personPassage(legacyPerson, 'f8200000-0000-4000-8000-000000000003', NOW);
  return { publications, collections, bindings, selected, identities, sources, connections, people,
    stalePerson, legacyPerson, freshPassage, stalePassage, legacyPassage };
}
let controls: ReturnType<typeof retainedControls>;

function mixedReadiness(): PersonReadiness {
  return personReadinessSchema.parse({ ...READY, diagnostics: [
    { identityKey: personIdentityKey(LEGACY_ID), canonicalId: LEGACY_ID, reason: 'PERSON_LEGACY_RECONCILIATION_REQUIRED' },
    { identityKey: personIdentityKey(STALE_ID), canonicalId: STALE_ID, reason: 'PERSON_IDENTITY_PROOF_STALE' },
  ].sort((left, right) => left.identityKey.localeCompare(right.identityKey)), diagnosticCount: 2, nextDiagnosticCursor: null });
}

interface BoundaryOptions {
  readiness: PersonReadiness;
  rpcError?: { name: string; error: { code: string; message: string } };
  finalRevision?: string;
  invalidOwner?: boolean;
  unexpectedPersonRows?: boolean;
  invalidBinding?: boolean;
  invalidReadiness?: boolean;
  emptyReadyPage?: boolean;
  emptyFinalProbe?: boolean;
  contradictorySnapshot?: boolean;
  scanSource?: boolean;
  mixedPopulation?: boolean;
  malformedDiagnostics?: boolean;
  diagnosticsPayload?: { diagnostics?: unknown; diagnosticCount?: unknown; nextDiagnosticCursor?: unknown; hasMoreDiagnostics?: unknown };
  expiredSnapshot?: boolean;
  refusePersonRpc?: boolean;
  pagedDiagnostics?: boolean;
  personArchiveError?: { identityKey: string; error: { code: string; message: string } };
  sharedNonpersonReference?: { personKey: string; nonpersonKey: string };
  malformedPersonSnapshotEvidence?: boolean;
  malformedNonpersonCanonicalCompetitor?: boolean;
  malformedPersonCanonicalOwner?: string;
}
function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}
function boundary(options: BoundaryOptions) {
  const acceptedPeople = options.mixedPopulation ? [controls.stalePerson, controls.people[0]] : controls.people;
  const nonpersonIdentityKeys = new Set(controls.bindings.map(binding => binding.identityKey));
  const acceptedPersonKeys = new Set(acceptedPeople.map(person => person.corrections[0].binding.identityKey));
  const collections = new Map(controls.collections);
  for (const request of [...acceptedPeople, controls.legacyPerson]) collections.set(request.versionId, request.collection);
  const issuedBindings: AuthorityBinding[] = [...controls.bindings,
    ...[...acceptedPeople, controls.legacyPerson].flatMap(request => request.corrections.map(row => row.binding))];
  const owners: Owner[] = issuedBindings.map(binding => ({ id: binding.entityId, name: binding.evidence.name,
    type: collections.get(binding.versionId)!.snapshot.records.find(record => record.recordId === binding.evidence.recordId)!.type,
    authority_keys: [binding.identityKey] }));
  owners.push({ id: UNREVIEWED_ID, name: 'Unreviewed Civic', type: 'person', authority_keys: [] });
  const nonpersonReferences: Reference[] = controls.publications.flatMap(request => request.names.map(row => ({
    identity_key: row.identityKey, record_id: row.recordId, normalized_name: row.normalizedName, version_id: request.versionId } )));
  const personReferences: Reference[] = acceptedPeople.flatMap(request => request.nameSurfaces.map(row => ({
    identity_key: row.identityKey, record_id: row.recordId, normalized_name: row.normalizedName, version_id: request.versionId } )));
  if (options.sharedNonpersonReference) {
    const nonperson = nonpersonReferences.find(row => row.identity_key === options.sharedNonpersonReference?.nonpersonKey);
    if (!nonperson) throw new Error('SHARED_NONPERSON_CONTROL_MISSING');
    for (const row of personReferences) if (row.identity_key === options.sharedNonpersonReference.personKey) {
      row.normalized_name = nonperson.normalized_name;
    }
  }
  const personRows = acceptedPeople.flatMap((request, index) => request.names.map(row => ({
    identity_key: row.identityKey, record_id: row.recordId, normalized_name: row.normalizedName,
    version_id: request.versionId, publication_hash: request.publicationHash, publication_revision: String(index + 1),
    accepted_at: new Date(request === controls.stalePerson ? NOW - STALE_AGE : NOW).toISOString(),
    owner: owners.find(owner => owner.id === row.recordId)!,
  }))).sort((left, right) => left.identity_key.localeCompare(right.identity_key));
  const references = [...nonpersonReferences, ...(options.readiness.state === 'ready' ? personReferences : [])];
  const canonicalReferences = [...nonpersonReferences, ...acceptedPeople.flatMap(request => request.names.map(row => ({
    identity_key: row.identityKey, normalized_name: row.normalizedName })))];
  const findReferences = (args: Record<string, unknown>) => references.filter(row => stringArray(args.p_names).includes(row.normalized_name)
    || row.identity_key === args.p_identity && canonicalReferences.some(item => item.identity_key === row.identity_key && item.normalized_name === row.normalized_name));
  const directoryReferences = (args: Record<string, unknown>) => references.filter(row => stringArray(args.p_words)
    .every(word => row.normalized_name.split(' ').includes(word)));
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  let scanAfter: string | null = null, scanRevision = 0;
  const personPassages = options.mixedPopulation
    ? [controls.freshPassage, controls.stalePassage, controls.legacyPassage] : [controls.freshPassage];
  const connectionRows = [...controls.connections, ...personPassages.map(passage => passage.row)];
  const sourceRecords = [...controls.sources, ...personPassages.map(passage => passage.source)];
  const articleRows = sourceRecords.map(source => ({ id: source.sourceRecordId, title: '', content: source.text,
    url: source.sourceUrl, published_at: source.publishedAt, platform: 'rss' }));
  const scanRow = { ...articleRows[0], content: articleRows[0].content
    + (options.mixedPopulation ? ' Jane Civic, chair of RiverWatch, spoke. Zola Civic, chair of RiverWatch, spoke. Legacy Civic, chair of RiverWatch, spoke.' : '')
    + ' Unreviewed Civic discussed RiverWatch.' };
  const articleRead = (url: URL) => {
    const filter = url.searchParams.get('id');
    if (filter?.startsWith('in.')) return articleRows.filter(row => filter.includes(row.id));
    if (!options.scanSource) return [];
    return filter?.startsWith('gt.') && scanRow.id <= filter.slice(3) ? [] : [scanRow];
  };
  const heads = controls.publications.map(request => ({ register_id: request.registerId, version_id: request.versionId, revoked: false }));
  const filteredBindings = (url: URL) => {
    let bindings = [...issuedBindings];
    const entity = url.searchParams.get('entity_id'), keys = url.searchParams.get('identity_key');
    if (entity) bindings = bindings.filter(binding => binding.entityId === entity.slice(3));
    if (keys) bindings = bindings.filter(binding => keys.slice(4, -1).split(',').includes(binding.identityKey));
    return bindings.map(binding => ({ body: options.invalidBinding ? { ...binding, entityId: UNREVIEWED_ID,
      id: sha256(stableJson([binding.identityKey, UNREVIEWED_ID])),
      evidence: { ...binding.evidence, existingEntityId: UNREVIEWED_ID } } : binding }));
  };
  const context = (args: Record<string, unknown>) => {
    const names = stringArray(args.p_names), words = stringArray(args.p_words), ids = stringArray(args.p_entity_ids);
    const contextReferences = options.contradictorySnapshot ? [...nonpersonReferences, ...personReferences] : references;
    const matched = contextReferences.filter(row => ids.includes(row.record_id) || names.includes(row.normalized_name)
      || words.includes(row.normalized_name));
    if (options.contradictorySnapshot) matched.push(...personReferences);
    const keys = new Set(matched.map(row => row.identity_key)), versions = new Set(matched.map(row => row.version_id));
    const bindings = issuedBindings.filter(binding => keys.has(binding.identityKey));
    const evidence = connectionRows.filter(row => keys.has(row.body.identityKey));
    return { version: 'entity-query-context-v1', observedAt: new Date(NOW - (options.expiredSnapshot ? 11000 : 0)).toISOString(),
      references: contextReferences.filter(row => versions.has(row.version_id))
        .map(row => ({ ...row, register_id: collections.get(row.version_id)!.snapshot.registerId })),
      heads: heads.filter(head => versions.has(head.version_id)),
      archives: [...collections].filter(([id]) => versions.has(id) && !stringArray(args.p_archive_versions).includes(id))
        .map(([id, collection]) => ({ id, collection })),
      canonicals: [...keys].map(identityKey => ({ identityKey, rows: [
        ...owners.filter(owner => owner.authority_keys.includes(identityKey)).map(owner =>
          options.malformedPersonCanonicalOwner === identityKey ? { ...owner, authority_keys: { [identityKey]: true } } : owner),
        ...(options.malformedNonpersonCanonicalCompetitor && !acceptedPersonKeys.has(identityKey)
          ? [{ id: UNREVIEWED_ID, name: 'Malformed Person Competitor', type: 'person', authority_keys: { restored: true } }] : []),
      ] })),
      bindings: bindings.map(body => ({ body, register_id: body.registerId, identity_key: body.identityKey })),
      evidence: evidence.map(row => ({ ...row,
        register_id: issuedBindings.find(binding => binding.identityKey === row.body.identityKey)!.registerId,
        identity_key: row.body.identityKey,
        body: options.malformedPersonSnapshotEvidence && acceptedPersonKeys.has(row.body.identityKey)
          ? { ...row.body, name: null } : row.body,
      })),
      sources: evidence.map(row => {
        const source = sourceRecords.find(item => row.body.sourceRecordId.startsWith(item.sourceRecordId))!;
        return { source_identity: 'articles', source_record_id: source.sourceRecordId,
          record: { text: source.text, url: source.sourceUrl, publishedAt: source.publishedAt, pageStart: null, pageEnd: null, class: 'news' } };
      }), ...([...keys].some(key => acceptedPersonKeys.has(key))
        ? { personReadiness: reportedReadiness() } : {}) };
  };
  const identityProblems = Array.from({ length: 101 }, (_, index) => ({ identityKey: sha256('identity-problem:' + index),
    canonicalId: null, reason: 'PERSON_IDENTITY_PUBLICATION_MISMATCH', sqlstate: '22P02', publicationHash: sha256('publication:' + index) }))
    .sort((left, right) => left.identityKey.localeCompare(right.identityKey));
  const registerProblems = Array.from({ length: 101 }, (_, index) => ({ receiptHash: sha256('register-problem:' + index),
    reason: 'PERSON_RECEIPT_MANIFEST_INVALID', sqlstate: '22023' }))
    .sort((left, right) => left.receiptHash.localeCompare(right.receiptHash));
  const reportedReadiness = (after: string | null = null) => {
    if (options.pagedDiagnostics) {
      const remaining = identityProblems.filter(row => after === null || row.identityKey > after), page = remaining.slice(0, 100);
      return { ...options.readiness, diagnostics: page, diagnosticCount: identityProblems.length,
        nextDiagnosticCursor: remaining.length > 100 ? page.at(-1)!.identityKey : null, hasMoreDiagnostics: remaining.length > 100,
        registerDiagnostics: registerProblems.slice(0, 100), registerDiagnosticCount: registerProblems.length,
        nextRegisterDiagnosticCursor: registerProblems[99].receiptHash, hasMoreRegisterDiagnostics: true };
    }
    if (options.invalidReadiness) return { ...options.readiness, reason: 'UNKNOWN_READINESS_REASON' };
    if (options.malformedDiagnostics) return { ...options.readiness,
      diagnostics: [{ identityKey: 'invalid-key', canonicalId: UNREVIEWED_ID, reason: 'PERSON_LEGACY_RECONCILIATION_REQUIRED' }],
      diagnosticCount: 1, nextDiagnosticCursor: null };
    if (options.diagnosticsPayload) return { ...options.readiness, ...options.diagnosticsPayload };
    return options.readiness;
  };
  const personEnvelope = (reader: string, rows: Reference[] | StoredConnection[], args: Record<string, unknown>) => {
    const candidate = personReferences.some(row => row.identity_key === args.p_identity
      || stringArray(args.p_names).includes(row.normalized_name)
      || stringArray(args.p_words).length > 0 && stringArray(args.p_words).every(word => row.normalized_name.split(' ').includes(word))
      || stringArray(args.p_identity_keys).includes(row.identity_key))
      || issuedBindings.some(row => row.registerId === PERSON_POLICY.registerId
        && (row.identityKey === args.p_identity || stringArray(args.p_identity_keys).includes(row.identityKey)))
      || owners.some(row => row.type === 'person' && (stringArray(args.p_names).includes(normalizeEntityName(row.name))
        || stringArray(args.p_words).length > 0 && stringArray(args.p_words).every(word => normalizeEntityName(row.name).split(' ').includes(word))));
    if (!candidate) return { rows: [], readiness: { state: 'not_requested', revision: null, reason: null }, diagnostic: null };
    if (options.rpcError?.name === 'person_publication_readiness') {
      const { code, message } = options.rpcError.error;
      return { rows: [], readiness: { state: 'unavailable', revision: null, reason: 'PERSON_READ_FAILED',
        operatorDiagnostic: { sqlstate: code, message } }, diagnostic: { sqlstate: code, message, reader } };
    }
    return { rows, readiness: reportedReadiness(), diagnostic: personDiagnosticFromReadiness(options.readiness, reader,
      typeof args.p_identity === 'string' ? [args.p_identity] : stringArray(args.p_identity_keys)) };
  };
  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input)), name = url.pathname.split('/').at(-1)!;
    const args = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    calls.push({ name, args });
    if (options.refusePersonRpc && ['person_publication_readiness', 'person_publication_readiness_status', 'list_readable_person_identities'].includes(name)) {
      throw new Error('PERSON_RPC_FORBIDDEN_IN_NONPERSON_READ');
    }
    if (options.rpcError?.name === name) return Response.json(options.rpcError.error, { status: 400 });
    if (name === 'entity_register_versions' && url.searchParams.get('select') === 'collection' && options.personArchiveError
      && issuedBindings.some(binding => binding.identityKey === options.personArchiveError?.identityKey
        && 'eq.' + binding.versionId === url.searchParams.get('id'))) {
      return Response.json(options.personArchiveError.error, { status: 400 });
    }
    const handlers: Record<string, () => unknown> = {
      entities: () => {
        const owner = owners.find(row => row.id === url.searchParams.get('id')?.slice(3));
        return owner ? [{ type: owner.type }] : [];
      },
      entity_register_heads: () => url.searchParams.get('register_id')?.startsWith('in.(') ? heads.filter(head => url.searchParams.get('register_id')!.includes(head.register_id)) : heads.find(head => head.register_id === url.searchParams.get('register_id')?.slice(3)) ?? null,
      entity_register_versions: () => {
        const collection = collections.get(url.searchParams.get('id')!.slice(3));
        return { register_id: collection?.snapshot.registerId, collection };
      },
      entity_authority_bindings: () => filteredBindings(url),
      articles: () => articleRead(url),
      entity_discovery_scan_progress: () => ({ after_id: scanAfter, revision: scanRevision }),
      find_entity_register_names: () => findReferences(args),
      find_nonperson_entity_register_names: () => findReferences(args).filter(row => !acceptedPersonKeys.has(row.identity_key)),
      find_person_entity_register_names_result: () => personEnvelope(name,
        findReferences(args).filter(row => acceptedPersonKeys.has(row.identity_key)), args),
      find_entity_canonical_identities: () => [
        ...owners.filter(owner => owner.authority_keys.includes(String(args.p_identity_key))
          || normalizeEntityName(owner.name) === normalizeEntityName(String(args.p_name))),
        ...(options.malformedNonpersonCanonicalCompetitor && controls.bindings.some(binding => binding.identityKey === args.p_identity_key)
          ? [{ id: UNREVIEWED_ID, name: String(args.p_name), type: 'person', authority_keys: { restored: true } }] : []),
      ],
      search_entity_directory: () => directoryReferences(args),
      search_nonperson_entity_directory: () => directoryReferences(args).filter(row => !acceptedPersonKeys.has(row.identity_key)),
      search_person_entity_directory_result: () => personEnvelope(name,
        directoryReferences(args).filter(row => acceptedPersonKeys.has(row.identity_key)), args),
      lookup_entity_evidence: () => connectionRows.filter(row => stringArray(args.p_identity_keys).includes(row.body.identityKey)),
      lookup_nonperson_entity_evidence: () => connectionRows.filter(row => nonpersonIdentityKeys.has(row.body.identityKey)
        && stringArray(args.p_identity_keys).includes(row.body.identityKey)),
      lookup_person_entity_evidence_result: () => personEnvelope(name, connectionRows.filter(row => acceptedPersonKeys.has(row.body.identityKey)
        && stringArray(args.p_identity_keys).includes(row.body.identityKey)), args),
      load_entity_query_context_v2: () => context(args),
      person_publication_readiness: () => reportedReadiness(typeof args.p_after === 'string' ? args.p_after : null),
      person_publication_readiness_status: () => reportedReadiness(),
      person_publication_register_diagnostics: () => {
        const remaining = registerProblems.filter(row => typeof args.p_after !== 'string' || row.receiptHash > args.p_after);
        const page = remaining.slice(0, 100);
        return { diagnostics: page, diagnosticCount: registerProblems.length,
          nextCursor: remaining.length > 100 ? page.at(-1)!.receiptHash : null, hasMore: remaining.length > 100 };
      },
      list_readable_person_identities: () => {
        const probe = args.p_limit === 1 && !args.p_identity_key && args.p_revision !== null;
        const revision = probe ? options.finalRevision ?? options.readiness.revision : options.readiness.revision;
        const rows = options.readiness.state === 'ready' || options.unexpectedPersonRows ? personRows : [];
        const matching = args.p_identity_key ? rows.filter(row => row.identity_key === args.p_identity_key) : rows;
        const selectedRows = options.emptyReadyPage || options.emptyFinalProbe && probe ? [] : matching.slice(0, Number(args.p_limit));
        return { version: 'person-publication-page-v1', revision, nextCursor: null,
          readiness: { ...reportedReadiness(), revision },
          rows: selectedRows.map(row => options.invalidOwner ? { ...row, record_id: UNREVIEWED_ID } : row) };
      },
      stage_entity_discovery_observations: () => ({ inserted: Array.isArray(args.p_rows) ? args.p_rows.length : 0, unchanged: 0 }),
      store_evidence_connections: () => ({ inserted: Array.isArray(args.p_connections) ? args.p_connections.length : 0, unchanged: 0 }),
      advance_entity_discovery_scan: () => {
        if (args.p_revision !== scanRevision) return false;
        scanAfter = typeof args.p_after_id === 'string' ? args.p_after_id : null;
        scanRevision++;
        return true;
      },
    };
    if (!Object.hasOwn(handlers, name)) throw new Error('UNEXPECTED_BOUNDARY_CALL:' + name);
    return Response.json(handlers[name]());
  };
  const db = createClient('https://readiness-fixture.invalid', 'offline-only', {
    global: { fetch: transport }, auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  return { db, calls, connectionRows, identityProblems, registerProblems };
}

async function personReaderResults(fixture: ReturnType<typeof boundary>, id: string) {
  const key = personIdentityKey(id), repository = createEntityEvidenceRepository(fixture.db);
  const sourceResult = await repository.loadIdentitySourceResult(key), source = sourceResult.source;
  const verified = source ? await loadVerifiedEntityEvidence(repository, key, NOW, 10) : null;
  const direct = await createConnectionRepository(fixture.db, repository).lookupEntityEvidence(id, 10);
  const snapshotRepository = createEntityEvidenceRepository(fixture.db);
  await snapshotRepository.prefetchQuery('', undefined, [id]);
  const snapshot = await snapshotRepository.connectionReader().lookupEntityEvidence(id, 10);
  const request = await createRequestConnectionRepository(fixture.db, [id]).lookupEntityEvidence(id, 10);
  return { repository, source, sourceResult, verified, direct, snapshot, request };
}

async function nonpersonReaderResults(fixture: ReturnType<typeof boundary>) {
  return Promise.all(controls.selected.map(async identity => {
    const repository = createEntityEvidenceRepository(fixture.db);
    const source = await repository.loadIdentitySource(identity.identityKey);
    const profile = source ? projectIdentitySource(source, NOW) : null;
    const verified = await loadVerifiedEntityEvidence(repository, identity.identityKey, NOW, 10);
    const direct = await createConnectionRepository(fixture.db, repository, repository.institutionAllocator).lookupEntityEvidence(identity.canonicalId, 10);
    const snapshotRepository = createEntityEvidenceRepository(fixture.db);
    await snapshotRepository.prefetchQuery('', undefined, [identity.canonicalId]);
    const snapshot = await snapshotRepository.connectionReader().lookupEntityEvidence(identity.canonicalId, 10);
    const request = await createRequestConnectionRepository(fixture.db, [identity.canonicalId]).lookupEntityEvidence(identity.canonicalId, 10);
    expect(profile?.existingEntityId).toBe(identity.canonicalId);
    expect(verified?.passages).toHaveLength(1);
    for (const page of [direct, snapshot, request]) expect(page.citations).toHaveLength(1);
    return { profile, verified, direct, snapshot, request, keys: await repository.findQueryIdentities(identity.name) };
  }));
}

describe('person readiness isolation at intercepted database boundaries', () => {
  beforeAll(() => {
    vi.useFakeTimers(); vi.setSystemTime(NOW); vi.stubEnv('ENTITY_APPOINTMENTS_ENABLED', 'false');
    vi.stubGlobal('fetch', vi.fn(() => { throw new Error('UNEXPECTED_EXTERNAL_FETCH'); }));
    controls = retainedControls();
  });
  afterAll(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

  it.each([
    { label: 'unranked historical receipt', state: { ...ABSENT, diagnostics: [{ identityKey: personIdentityKey(LEGACY_ID),
      canonicalId: LEGACY_ID, reason: 'PERSON_LEGACY_RECONCILIATION_REQUIRED' }], diagnosticCount: 1, nextDiagnosticCursor: null } },
    { label: 'legacy person without revision', state: { ...ABSENT, diagnostics: [{ identityKey: personIdentityKey(LEGACY_ID),
      canonicalId: LEGACY_ID, reason: 'PERSON_LEGACY_RECONCILIATION_REQUIRED' }], diagnosticCount: 1, nextDiagnosticCursor: null } },
    { label: 'missing person head', state: { state: 'unreconciled', revision: null, reason: 'PERSON_PUBLICATION_HEAD_MISSING' } },
    { label: 'mismatched person head', state: { state: 'unreconciled', revision: null, reason: 'PERSON_PUBLICATION_HEAD_MISMATCH' } },
    { label: 'revoked person head', state: { state: 'revoked', revision: null, reason: null } },
  ])('keeps accepted nonperson reader values unchanged when the boundary reports $label', async ({ state }) => {
    const readiness = personReadinessSchema.parse(state);
    const baseline = boundary({ readiness: ABSENT }), interrupted = boundary({ readiness });
    expect(JSON.stringify(await nonpersonReaderResults(interrupted))).toBe(JSON.stringify(await nonpersonReaderResults(baseline)));
    const repository = createEntityEvidenceRepository(interrupted.db);
    expect(await repository.loadPublishedPersonSources(() => {})).toMatchObject({ sources: [], readiness });
    expect(await repository.loadIdentitySource(personIdentityKey(UNREVIEWED_ID))).toBeNull();
    const directory = await repository.searchDirectoryProfilesResult('Unreviewed Civic', NOW);
    expect(directory.profiles).toEqual([]);
    if (readiness.state === 'unreconciled') expect(directory.personDiagnostic).toMatchObject({ sqlstate: 'P0001', message: readiness.reason });
    const cleanConnector = await createPublishedCorpusConnector(baseline.db, NOW + 60000);
    const interruptedConnector = await createPublishedCorpusConnector(interrupted.db, NOW + 60000);
    expect(interruptedConnector.inventory).toEqual(cleanConnector.inventory);
    expect(interruptedConnector.inventory.some(row => row.canonicalId === UNREVIEWED_ID)).toBe(false);
    expect(interruptedConnector.personReadiness).toEqual(readiness);
    const result = await interruptedConnector.connect([controls.sources[0]]);
    expect(result).toMatchObject({ observations: 1, inserted: 1, unchanged: 0, deferred: 0 });
    if (readiness.state === 'unreconciled' || 'diagnosticCount' in readiness && readiness.diagnosticCount !== 0) expect(result).toHaveProperty('personReadiness', readiness);
    else expect(result).not.toHaveProperty('personReadiness');
    expect(interrupted.calls.some(call => call.name === 'list_readable_person_identities')).toBe(true);
  });

  it('keeps a clean absent-state connector result compatible with the existing count contract', async () => {
    const fixture = boundary({ readiness: ABSENT });
    const connector = await createPublishedCorpusConnector(fixture.db, NOW + 60000);
    expect(connector.personReadiness).toEqual(ABSENT);
    expect(await connector.connect([controls.sources[0]])).toEqual({ observations: 1, inserted: 1, unchanged: 0, deferred: 0 });
  });

  it('reads parties, organisations and institutions without touching a person RPC', async () => {
    const baseline = boundary({ readiness: ABSENT }), fixture = boundary({ readiness: mixedReadiness(), refusePersonRpc: true });
    expect(JSON.stringify(await nonpersonReaderResults(fixture))).toBe(JSON.stringify(await nonpersonReaderResults(baseline)));
    for (const identity of controls.selected) {
      const repository = createEntityEvidenceRepository(fixture.db);
      const profiles = await repository.searchDirectoryProfiles(identity.name, NOW);
      expect(profiles).toMatchObject([{ identityKey: identity.identityKey, existingEntityId: identity.canonicalId }]);
    }
    expect(fixture.calls.filter(call => ['person_publication_readiness', 'person_publication_readiness_status', 'list_readable_person_identities'].includes(call.name))).toEqual([]);
  });

  it('rejects person identity projection from a contradictory unreadable snapshot while nonperson readers remain intact', async () => {
    const fixture = boundary({ readiness: { state: 'unreconciled', revision: null,
      reason: 'PERSON_PUBLICATION_HEAD_MISMATCH' }, contradictorySnapshot: true });
    const actual = await nonpersonReaderResults(fixture), expected = await nonpersonReaderResults(boundary({ readiness: ABSENT }));
    expect(actual.map(row => row.profile)).toEqual(expected.map(row => row.profile));
    expect(actual.map(row => row.snapshot.citations)).toEqual(expected.map(row => row.snapshot.citations));
    expect(actual.map(row => row.request.citations)).toEqual(expected.map(row => row.request.citations));
    expect(actual.map(row => row.verified)).toEqual(expected.map(row => row.verified));
    const repository = createEntityEvidenceRepository(fixture.db), key = controls.people[0].corrections[0].binding.identityKey;
    await repository.prefetchQuery('Jane Civic');
    await expect(repository.loadIdentitySource(key)).rejects.toBeInstanceOf(PersonReadUnavailableError);
  });

  it.each(['page', 'batch'])('keeps the unreadable diagnostic through the corpus %s and stages an unknown person without accepting it', async mode => {
    const readiness = personReadinessSchema.parse({ state: 'unreconciled', revision: null, reason: 'PERSON_PUBLICATION_HEAD_MISMATCH' });
    const fixture = boundary({ readiness, scanSource: true });
    const result = mode === 'page'
      ? await scanCorpusPage(fixture.db, 'articles', NOW + 60000, await createPublishedCorpusConnector(fixture.db, NOW + 60000))
      : await scanCorpusBatch(fixture.db, 'articles', NOW + 60000);
    expect(result).toMatchObject({ records: 1, connectionsInserted: 1, personReadiness: readiness });
    const staged = fixture.calls.filter(call => call.name === 'stage_entity_discovery_observations').flatMap(call =>
      Array.isArray(call.args.p_rows) ? call.args.p_rows : []) as Array<Record<string, unknown>>;
    expect(staged.some(row => row.name === 'Unreviewed Civic')).toBe(true);
    const written = fixture.calls.filter(call => call.name === 'store_evidence_connections').flatMap(call =>
      Array.isArray(call.args.p_connections) ? call.args.p_connections : []) as Array<Record<string, unknown>>;
    expect(written).toHaveLength(1);
    expect(written[0].identityKey).toBe(controls.selected[0].identityKey);
    expect(written.some(row => row.identityKey === personIdentityKey(UNREVIEWED_ID))).toBe(false);
  });

  it('keeps absent-state corpus page and batch results free of an added readiness field', async () => {
    const pageFixture = boundary({ readiness: ABSENT, scanSource: true });
    const page = await scanCorpusPage(pageFixture.db, 'articles', NOW + 60000,
      await createPublishedCorpusConnector(pageFixture.db, NOW + 60000));
    expect(page).not.toHaveProperty('personReadiness');
    const batchFixture = boundary({ readiness: ABSENT, scanSource: true });
    expect(await scanCorpusBatch(batchFixture.db, 'articles', NOW + 60000)).toEqual({ source: 'articles', records: 1,
      observations: 3, pages: 2, sweepComplete: true, connectionsInserted: 1, connectionsUnchanged: 0, connectionsDeferred: 0 });
  });

  it('enumerates two reviewed versions cumulatively with the original UUIDs and retained aliases', async () => {
    const fixture = boundary({ readiness: READY }), repository = createEntityEvidenceRepository(fixture.db);
    const loaded = await repository.loadPublishedPersonSources(() => {});
    expect(loaded.readiness).toEqual(READY); expect(loaded.revision).toBe('2'); expect(loaded.sources).toHaveLength(2);
    const connector = await createPublishedCorpusConnector(fixture.db, NOW + 60000);
    for (const request of controls.people) {
      const correction = request.corrections[0], expected = correction.expected!;
      expect(connector.inventory.find(row => row.canonicalId === expected.id)).toMatchObject({ versionId: request.versionId,
        names: request.nameSurfaces.map(row => row.value) });
      expect(await repository.findQueryIdentities(expected.name)).toEqual([correction.binding.identityKey]);
      const alias = request.nameSurfaces.find(row => row.kind === 'alias')!.value;
      expect(await repository.findQueryIdentities(alias)).toEqual([correction.binding.identityKey]);
      const source = await repository.loadIdentitySource(correction.binding.identityKey);
      expect(source && projectIdentitySource(source, NOW)?.existingEntityId).toBe(expected.id);
    }
    expect(connector.inventory).toHaveLength(controls.identities.length + 2);
    expect(await repository.findQueryIdentities('Civic')).toEqual([]);
  });

  it('keeps fresh accepted Y readable with its UUID, aliases and genuine stored passage beside legacy X and stale Z', async () => {
    const readiness = mixedReadiness(), fixture = boundary({ readiness, mixedPopulation: true });
    expect(JSON.stringify(await nonpersonReaderResults(fixture)))
      .toBe(JSON.stringify(await nonpersonReaderResults(boundary({ readiness: ABSENT }))));
    const id = controls.people[0].corrections[0].binding.entityId, key = personIdentityKey(id);
    const result = await personReaderResults(fixture, id);
    expect(result.source).not.toBeNull();
    expect(result.source && result.repository.projectAcceptedIdentity(result.source, NOW))
      .toMatchObject({ identityKey: key, existingEntityId: id, name: 'Jane Civic' });
    for (const name of ['Jane Civic', 'Jane River']) {
      expect(await result.repository.findQueryIdentities(name)).toEqual([key]);
      expect(await result.repository.searchDirectoryProfiles(name, NOW))
        .toMatchObject([{ identityKey: key, existingEntityId: id, name: 'Jane Civic' }]);
    }
    expect(result.verified?.passages).toMatchObject([{ sourceId: controls.freshPassage.source.sourceRecordId,
      text: controls.freshPassage.source.text, evidenceKind: 'mention' }]);
    for (const page of [result.direct, result.snapshot, result.request]) {
      expect(page.citations).toHaveLength(1);
      expect(page.citations[0]).toMatchObject({ connectionId: controls.freshPassage.row.id,
        identityKey: key, sourceId: controls.freshPassage.source.sourceRecordId,
        contextText: controls.freshPassage.source.text, allocationReason: 'source_verified_person_context' });
    }
  });

  it('withholds legacy and canonical-only X from accepted readers even with a well-formed legacy connection row', async () => {
    const fixture = boundary({ readiness: mixedReadiness(), mixedPopulation: true });
    expect(fixture.connectionRows.filter(row => row.body.identityKey === personIdentityKey(LEGACY_ID)))
      .toEqual([controls.legacyPassage.row]);
    for (const [id, names] of [[LEGACY_ID, ['Legacy Civic', 'Legacy River']],
      [UNREVIEWED_ID, ['Unreviewed Civic']]] as const) {
      const result = await personReaderResults(fixture, id);
      expect(result.source).toBeNull(); expect(result.verified).toBeNull();
      if (id === LEGACY_ID) expect(result.sourceResult.personDiagnostic).toMatchObject({ message: expect.stringContaining('PERSON_LEGACY_RECONCILIATION_REQUIRED') });
      for (const page of [result.direct, result.snapshot, result.request]) expect(page.citations).toEqual([]);
      for (const name of names) {
        expect(await result.repository.findQueryIdentities(name)).toEqual([]);
        expect((await result.repository.searchDirectoryProfilesResult(name, NOW)).profiles).toEqual([]);
      }
    }
  });

  it('retains accepted Z identity and aliases after proof expiry without refreshing bytes or returning current verified evidence', async () => {
    const fixture = boundary({ readiness: mixedReadiness(), mixedPopulation: true });
    const key = personIdentityKey(STALE_ID), result = await personReaderResults(fixture, STALE_ID);
    expect(fixture.connectionRows.filter(row => row.body.identityKey === key)).toEqual([controls.stalePassage.row]);
    expect(result.source).not.toBeNull();
    if (!result.source) throw new Error('STALE_ACCEPTED_IDENTITY_CONTROL_MISSING');
    expect(stableJson(result.source.personCollection)).toBe(stableJson(controls.stalePerson.collection));
    expect(result.source.receipt).toEqual(controls.stalePerson.collection.receipt);
    const accepted = result.repository.projectAcceptedIdentity(result.source, NOW);
    expect(accepted).toMatchObject({ identityKey: key, existingEntityId: STALE_ID, name: 'Zola Civic' });
    expect(Date.parse(accepted!.expiresAt)).toBeLessThan(NOW);
    expect(projectIdentitySource(result.source, NOW)).toBeNull(); expect(result.verified).toBeNull();
    expect(result.repository.acceptedIdentityNames(result.source)).toEqual(['Zola Civic', 'Zola River']);
    for (const name of ['Zola Civic', 'Zola River']) {
      expect(await result.repository.findQueryIdentities(name)).toEqual([key]);
      const profiles = await result.repository.searchDirectoryProfiles(name, NOW);
      expect(profiles).toMatchObject([{ identityKey: key, existingEntityId: STALE_ID }]);
      expect(profiles[0].expiresAt).toBe(accepted!.expiresAt);
    }
    for (const page of [result.direct, result.snapshot, result.request]) expect(page.citations).toEqual([]);
  });

  it('enumerates Y and expired Z, excludes X, and accepts only Y when the mixed connector rechecks current proof', async () => {
    const readiness = mixedReadiness(), fixture = boundary({ readiness, mixedPopulation: true });
    const repository = createEntityEvidenceRepository(fixture.db), loaded = await repository.loadPublishedPersonSources(() => {});
    expect(loaded.readiness).toEqual(readiness); expect(loaded.sources).toHaveLength(2);
    const connector = await createPublishedCorpusConnector(fixture.db, NOW + 60000);
    expect(connector.personReadiness).toEqual(readiness);
    for (const person of [controls.people[0], controls.stalePerson]) {
      expect(connector.inventory.find(row => row.canonicalId === person.corrections[0].binding.entityId))
        .toMatchObject({ identityKey: person.corrections[0].binding.identityKey,
          versionId: person.versionId, names: person.nameSurfaces.map(row => row.value) });
    }
    for (const id of [LEGACY_ID, UNREVIEWED_ID]) expect(connector.inventory.some(row => row.canonicalId === id)).toBe(false);
    expect(await connector.connect([controls.freshPassage.source, controls.stalePassage.source, controls.legacyPassage.source]))
      .toEqual({ observations: 2, inserted: 1, unchanged: 0, deferred: 1, personReadiness: readiness });
    const written = fixture.calls.filter(call => call.name === 'store_evidence_connections').flatMap(call =>
      Array.isArray(call.args.p_connections) ? call.args.p_connections : []) as Array<Record<string, unknown>>;
    expect(written).toHaveLength(1); expect(written[0]).toMatchObject({ identityKey: personIdentityKey(controls.people[0].corrections[0].binding.entityId) });
    expect(written.some(row => [personIdentityKey(STALE_ID), personIdentityKey(LEGACY_ID), personIdentityKey(UNREVIEWED_ID)]
      .includes(String(row.identityKey)))).toBe(false);
  });

  it('consumes an identity-local UUID-corruption diagnostic without withholding accepted Y or stale Z', async () => {
    const readiness = personReadinessSchema.parse({ ...mixedReadiness(), diagnostics: [
      { identityKey: personIdentityKey(LEGACY_ID), canonicalId: LEGACY_ID, reason: 'PERSON_IDENTITY_PUBLICATION_MISMATCH',
        sqlstate: '22P02', publicationHash: controls.legacyPerson.publicationHash },
      { identityKey: personIdentityKey(STALE_ID), canonicalId: STALE_ID, reason: 'PERSON_IDENTITY_PROOF_STALE',
        sqlstate: null, publicationHash: controls.stalePerson.publicationHash },
    ].sort((left, right) => left.identityKey.localeCompare(right.identityKey)), hasMoreDiagnostics: false });
    const fixture = boundary({ readiness, mixedPopulation: true });
    const fresh = await personReaderResults(fixture, controls.people[0].corrections[0].binding.entityId);
    expect(fresh.verified?.passages).toHaveLength(1);
    const legacy = await personReaderResults(fixture, LEGACY_ID);
    expect(legacy.source).toBeNull(); expect(legacy.verified).toBeNull();
    for (const page of [legacy.direct, legacy.snapshot, legacy.request]) expect(page.citations).toEqual([]);
    const stale = await personReaderResults(fixture, STALE_ID);
    expect(stale.source && stale.repository.projectAcceptedIdentity(stale.source, NOW)?.existingEntityId).toBe(STALE_ID);
    expect(stale.verified).toBeNull();
    const connector = await createPublishedCorpusConnector(fixture.db, NOW + 60000);
    expect(connector.personReadiness).toEqual(readiness);
    expect(connector.inventory.some(row => row.canonicalId === LEGACY_ID)).toBe(false);
    for (const id of [STALE_ID, controls.people[0].corrections[0].binding.entityId]) {
      expect(connector.inventory.some(row => row.canonicalId === id)).toBe(true);
    }
    expect(JSON.stringify(await nonpersonReaderResults(fixture)))
      .toBe(JSON.stringify(await nonpersonReaderResults(boundary({ readiness: ABSENT }))));
  });

  it('retains accepted Y when combined enumeration isolates X hydration, while strict enumeration and X lookup retain the original error', async () => {
    const x = controls.people[1].corrections[0].binding, y = controls.people[0].corrections[0].binding;
    const error = { code: 'XX000', message: 'accepted X archive read failed' };
    const fixture = boundary({ readiness: READY, personArchiveError: { identityKey: x.identityKey, error } });
    const strict = createEntityEvidenceRepository(fixture.db);
    await expect(strict.loadPublishedPersonSources(() => {})).rejects.toMatchObject({
      message: 'REGISTER_ARCHIVE_UNAVAILABLE', cause: expect.objectContaining(error),
    });
    await expect(createEntityEvidenceRepository(fixture.db).loadIdentitySource(x.identityKey)).rejects.toMatchObject({
      // Diagnostics keep the SQLSTATE and an allowlisted code; the driver text stays only on the strict cause.
      message: 'PERSON_READ_UNAVAILABLE', diagnostic: { sqlstate: error.code, message: 'PERSON_READ_FAILED' }, partialResult: { source: null },
    });
    const failures: Array<{ identityKey: string; canonicalId: string; versionId: string; publicationHash: string; error: unknown }> = [];
    const repository = createEntityEvidenceRepository(fixture.db);
    const loaded = await repository.loadPublishedPersonSources(() => {}, (row, cause) => failures.push({
      identityKey: row.identity_key, canonicalId: row.record_id, versionId: row.version_id,
      publicationHash: row.publication_hash, error: cause,
    }));
    expect(loaded.sources.map(source => repository.projectAcceptedIdentity(source, NOW)?.existingEntityId)).toEqual([y.entityId]);
    expect(failures).toMatchObject([{ identityKey: x.identityKey, canonicalId: x.entityId, versionId: x.versionId,
      publicationHash: controls.people[1].publicationHash,
      error: { message: 'REGISTER_ARCHIVE_UNAVAILABLE', cause: expect.objectContaining(error) } }]);
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const connector = await createPublishedCorpusConnector(fixture.db, NOW + 60000);
      expect(connector.inventory.some(row => row.canonicalId === y.entityId)).toBe(true);
      expect(connector.inventory.some(row => row.canonicalId === x.entityId)).toBe(false);
      for (const identity of controls.selected) expect(connector.inventory.some(row => row.canonicalId === identity.canonicalId)).toBe(true);
      expect(connector.personReadiness).toMatchObject({ state: 'ready', acceptedCount: 1,
        hydrationDiagnosticCount: 1, hasMoreHydrationDiagnostics: false, nextHydrationDiagnosticCursor: null,
        hydrationDiagnostics: [{ identityKey: x.identityKey, canonicalId: x.entityId, sqlstate: error.code, message: 'PERSON_READ_FAILED' }] });
      expect(connector.hydrationDiagnosticPage?.()).toMatchObject({ diagnosticCount: 1, hasMore: false, nextCursor: null,
        diagnostics: [{ identityKey: x.identityKey, canonicalId: x.entityId, sqlstate: error.code }] });
      expect(await connector.connect([controls.freshPassage.source, controls.sources[0]]))
        .toMatchObject({ observations: 2, inserted: 2, unchanged: 0, deferred: 0 });
      const log = JSON.stringify(warnings.mock.calls);
      expect(log).toContain(x.identityKey); expect(log).toContain(x.entityId); expect(log).toContain(error.code);
    } finally { warnings.mockRestore(); }
    expect(JSON.stringify(await nonpersonReaderResults(fixture)))
      .toBe(JSON.stringify(await nonpersonReaderResults(boundary({ readiness: ABSENT }))));
  });

  it('retains independently verified nonperson name and directory results when a matching person reference fails hydration', async () => {
    const x = controls.people[1].corrections[0].binding, company = controls.selected[1];
    const fixture = boundary({ readiness: READY,
      personArchiveError: { identityKey: x.identityKey, error: { code: 'XX000', message: 'matching person archive read failed' } },
      sharedNonpersonReference: { personKey: x.identityKey, nonpersonKey: company.identityKey } });
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const repository = createEntityEvidenceRepository(fixture.db);
      const candidates = await repository.loadIdentitySourcesForNameResult(company.name, 50);
      expect(candidates.sources.map(source => projectIdentitySource(source, NOW)?.existingEntityId)).toEqual([company.canonicalId]);
      expect(candidates.personDiagnostic).toMatchObject({ sqlstate: 'XX000', message: 'PERSON_READ_FAILED' });
      const directory = await createEntityEvidenceRepository(fixture.db).searchDirectoryProfilesResult(company.name, NOW), profiles = directory.profiles;
      expect(directory.personDiagnostic).toMatchObject({ sqlstate: 'XX000', message: 'PERSON_READ_FAILED' });
      expect(JSON.stringify([candidates.personDiagnostic, directory.personDiagnostic, warnings.mock.calls]))
        .not.toContain('matching person archive read failed');
      expect(profiles).toMatchObject([{ identityKey: company.identityKey, existingEntityId: company.canonicalId, name: company.name }]);
      expect(profiles).toHaveLength(1);
      expect(JSON.stringify(warnings.mock.calls)).toContain(x.identityKey);
      expect(JSON.stringify(profiles)).not.toContain('operatorDiagnostic');
      expect(JSON.stringify(profiles)).not.toContain('matching person archive read failed');
    } finally { warnings.mockRestore(); }
  });

  it('reports a failed person owner read during query resolution instead of silent ambiguity', async () => {
    const x = controls.people[1].corrections[0].binding, company = controls.selected[1];
    const fixture = boundary({ readiness: READY,
      personArchiveError: { identityKey: x.identityKey, error: { code: 'XX000', message: 'matching person archive read failed' } },
      sharedNonpersonReference: { personKey: x.identityKey, nonpersonKey: company.identityKey } });
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const result = await createEntityEvidenceRepository(fixture.db).findQueryIdentitiesResult(`What did ${company.name} say?`);
      // The shared name cannot be resolved while its person owner is unreadable, and the failure is reported.
      expect(result.identityKeys).not.toContain(company.identityKey);
      expect(result.personDiagnostic).toMatchObject({ sqlstate: 'XX000', message: 'PERSON_READ_FAILED' });
      expect(JSON.stringify([result, warnings.mock.calls])).not.toContain('matching person archive read failed');
      // An unrelated name in the same request still resolves.
      const unrelated = controls.selected.find(identity => identity.name !== company.name)!;
      const mixed = await createEntityEvidenceRepository(fixture.db).findQueryIdentitiesResult(`${company.name} and ${unrelated.name}`);
      expect(mixed.identityKeys).toContain(unrelated.identityKey);
      expect(mixed.personDiagnostic).toMatchObject({ message: 'PERSON_READ_FAILED' });
    } finally { warnings.mockRestore(); }
  });

  it('isolates malformed person evidence before unrelated nonperson request evidence is parsed', async () => {
    const nonperson = controls.selected[0], person = controls.people[0].corrections[0].binding;
    const fixture = boundary({ readiness: READY, malformedPersonSnapshotEvidence: true });
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const snapshot = await loadQueryReadSnapshot(fixture.db, [], [], undefined, [], [nonperson.canonicalId, person.entityId]);
      expect(snapshot).not.toBeNull();
      expect(snapshot?.evidence).toHaveLength(1);
      expect(snapshot?.evidence[0].id).toBe(controls.connections[0].id);
      const result = await createRequestConnectionRepository(fixture.db, [nonperson.canonicalId, person.entityId])
        .lookupEntityEvidence(nonperson.canonicalId, 10);
      expect(result.citations).toEqual((await createRequestConnectionRepository(boundary({ readiness: ABSENT }).db, [nonperson.canonicalId])
        .lookupEntityEvidence(nonperson.canonicalId, 10)).citations);
      expect(result.citations).toMatchObject([{ connectionId: controls.connections[0].id, identityKey: nonperson.identityKey }]);
      expect(JSON.stringify(warnings.mock.calls)).toContain(person.identityKey);
      expect(JSON.stringify(result)).not.toContain('operatorDiagnostic');
    } finally { warnings.mockRestore(); }
    await expect(loadQueryReadSnapshot(fixture.db, [], [], undefined, [], [person.entityId])).rejects.toThrow();
  });

  it('fails closed on malformed canonical competitors instead of filtering person owners out of nonperson contexts', async () => {
    const fixture = boundary({ readiness: READY, malformedNonpersonCanonicalCompetitor: true, refusePersonRpc: true });
    await expect(createEntityEvidenceRepository(fixture.db).loadIdentitySource(controls.selected[0].identityKey)).rejects.toThrow();
    await expect(loadQueryReadSnapshot(fixture.db, [], [], undefined, [], [controls.selected[0].canonicalId])).rejects.toThrow();
    expect(fixture.calls.filter(call => ['person_publication_readiness', 'person_publication_readiness_status', 'list_readable_person_identities']
      .includes(call.name))).toEqual([]);
  });

  it('contains malformed person readiness at a mixed snapshot boundary while strict person-only snapshots reject it', async () => {
    const nonperson = controls.selected[0], person = controls.people[0].corrections[0].binding;
    const fixture = boundary({ readiness: READY, invalidReadiness: true });
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const snapshot = await loadQueryReadSnapshot(fixture.db, [], [], undefined, [], [nonperson.canonicalId, person.entityId]);
      expect(snapshot).not.toBeNull();
      expect(snapshot?.personReadiness).toMatchObject({ state: 'unavailable', reason: 'PERSON_READ_FAILED' });
      expect(snapshot?.references.some(row => row.register_id === PERSON_POLICY.registerId)).toBe(false);
      expect(snapshot?.evidence.map(row => row.id)).toEqual([controls.connections[0].id]);
      const result = await createRequestConnectionRepository(fixture.db, [nonperson.canonicalId, person.entityId])
        .lookupEntityEvidence(nonperson.canonicalId, 10);
      expect(result.citations).toEqual((await createRequestConnectionRepository(boundary({ readiness: ABSENT }).db, [nonperson.canonicalId])
        .lookupEntityEvidence(nonperson.canonicalId, 10)).citations);
      expect(result.citations).toHaveLength(1);
      expect(JSON.stringify(warnings.mock.calls)).toContain('PERSON_READ_FAILED');
      expect(result).toHaveProperty('personSection.state', 'unavailable');
      expect(result).toHaveProperty('personReadiness.state', 'unavailable');
    } finally { warnings.mockRestore(); }
    await expect(loadQueryReadSnapshot(fixture.db, [], [], undefined, [], [person.entityId])).rejects.toThrow();
  });

  it('isolates a malformed accepted X canonical owner while Y and nonperson evidence remain readable in a mixed snapshot', async () => {
    const nonperson = controls.selected[0], y = controls.people[0].corrections[0].binding, x = controls.people[1].corrections[0].binding;
    const fixture = boundary({ readiness: READY, malformedPersonCanonicalOwner: x.identityKey });
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const snapshot = await loadQueryReadSnapshot(fixture.db, [], [], undefined, [], [nonperson.canonicalId, y.entityId, x.entityId]);
      expect(snapshot).not.toBeNull();
      expect(snapshot?.references.some(row => row.identity_key === x.identityKey)).toBe(false);
      expect(snapshot?.canonicals.some(row => row.identityKey === x.identityKey)).toBe(false);
      expect(snapshot?.references.some(row => row.identity_key === y.identityKey)).toBe(true);
      expect(snapshot?.evidence.map(row => row.id).sort()).toEqual([controls.connections[0].id, controls.freshPassage.row.id].sort());
      const reader = createRequestConnectionRepository(fixture.db, [nonperson.canonicalId, y.entityId, x.entityId]);
      expect((await reader.lookupEntityEvidence(nonperson.canonicalId, 10)).citations)
        .toMatchObject([{ connectionId: controls.connections[0].id, identityKey: nonperson.identityKey }]);
      expect((await reader.lookupEntityEvidence(y.entityId, 10)).citations)
        .toMatchObject([{ connectionId: controls.freshPassage.row.id, identityKey: y.identityKey }]);
      expect((await reader.lookupEntityEvidence(x.entityId, 10)).citations).toEqual([]);
      expect(JSON.stringify(warnings.mock.calls)).toContain(x.identityKey);
      expect(JSON.stringify(warnings.mock.calls)).toContain(x.entityId);
    } finally { warnings.mockRestore(); }
    await expect(loadQueryReadSnapshot(fixture.db, [], [], undefined, [], [x.entityId])).rejects.toThrow();
  });

  it('retains first-page totals and flags while all 101 identity and receipt diagnostics are retrievable through operator cursors', async () => {
    const readiness: PersonReadiness = { state: 'unreconciled', revision: null, reason: 'PERSON_RECEIPT_MANIFEST_INVALID' };
    const fixture = boundary({ readiness, pagedDiagnostics: true }), repository = createEntityEvidenceRepository(fixture.db);
    const connector = await createPublishedCorpusConnector(fixture.db, NOW + 60000);
    expect(connector.inventory).toHaveLength(controls.identities.length);
    expect(connector.personReadiness).toMatchObject({ state: 'unreconciled', diagnosticCount: 101, hasMoreDiagnostics: true,
      registerDiagnosticCount: 101, hasMoreRegisterDiagnostics: true });
    const connected = await connector.connect([controls.sources[0]]);
    expect(connected).toMatchObject({ inserted: 1, deferred: 0, personReadiness: connector.personReadiness });
    const first = await repository.getPersonReadiness();
    if (!('diagnostics' in first) || !first.diagnostics || !first.nextDiagnosticCursor) throw new Error('OPERATOR_DIAGNOSTIC_FIRST_PAGE_MISSING');
    expect(first.diagnostics).toHaveLength(100); expect(first.diagnosticCount).toBe(101); expect(first.hasMoreDiagnostics).toBe(true);
    const second = await repository.getPersonReadiness(undefined, first.nextDiagnosticCursor);
    if (!('diagnostics' in second) || !second.diagnostics) throw new Error('OPERATOR_DIAGNOSTIC_SECOND_PAGE_MISSING');
    expect(second.diagnostics).toHaveLength(1); expect(second.diagnosticCount).toBe(101);
    expect(second.nextDiagnosticCursor).toBeNull(); expect(second.hasMoreDiagnostics).toBe(false);
    expect([...first.diagnostics, ...second.diagnostics]).toEqual(fixture.identityProblems);
    expect(new Set([...first.diagnostics, ...second.diagnostics].map(row => row.identityKey))).toHaveProperty('size', 101);
    const registerFirst = await repository.getPersonRegisterDiagnostics();
    expect(registerFirst.diagnostics).toHaveLength(100); expect(registerFirst.diagnosticCount).toBe(101); expect(registerFirst.hasMore).toBe(true);
    if (!registerFirst.nextCursor) throw new Error('OPERATOR_REGISTER_CURSOR_MISSING');
    const registerSecond = await repository.getPersonRegisterDiagnostics(undefined, registerFirst.nextCursor);
    expect(registerSecond.diagnostics).toHaveLength(1); expect(registerSecond.diagnosticCount).toBe(101);
    expect(registerSecond.nextCursor).toBeNull(); expect(registerSecond.hasMore).toBe(false);
    expect([...registerFirst.diagnostics, ...registerSecond.diagnostics]).toEqual(fixture.registerProblems);
    expect(fixture.calls.filter(call => call.name === 'person_publication_readiness').map(call => call.args.p_after))
      .toEqual([null, first.nextDiagnosticCursor]);
    expect(fixture.calls.filter(call => call.name === 'person_publication_register_diagnostics').map(call => call.args.p_after))
      .toEqual([null, registerFirst.nextCursor]);
  });

  it.each(['page', 'batch'])('retains per-person diagnostics and the Y/X/Z outcome through a mixed corpus %s', async mode => {
    const readiness = mixedReadiness(), fixture = boundary({ readiness, mixedPopulation: true, scanSource: true });
    const result = mode === 'page'
      ? await scanCorpusPage(fixture.db, 'articles', NOW + 60000, await createPublishedCorpusConnector(fixture.db, NOW + 60000))
      : await scanCorpusBatch(fixture.db, 'articles', NOW + 60000);
    expect(result).toMatchObject({ records: 1, connectionsInserted: 2, connectionsDeferred: 1, personReadiness: readiness });
    const staged = fixture.calls.filter(call => call.name === 'stage_entity_discovery_observations').flatMap(call =>
      Array.isArray(call.args.p_rows) ? call.args.p_rows : []) as Array<Record<string, unknown>>;
    expect(staged.some(row => row.name === 'Legacy Civic')).toBe(true);
    expect(staged.some(row => row.name === 'Unreviewed Civic')).toBe(true);
    const written = fixture.calls.filter(call => call.name === 'store_evidence_connections').flatMap(call =>
      Array.isArray(call.args.p_connections) ? call.args.p_connections : []) as Array<Record<string, unknown>>;
    expect(written).toHaveLength(2);
    expect(written.map(row => row.identityKey).sort()).toEqual([controls.selected[0].identityKey,
      personIdentityKey(controls.people[0].corrections[0].binding.entityId)].sort());
  });

  it.each(['PERSON_LEGACY_RECONCILIATION_REQUIRED', 'prefix PERSON_LEGACY_RECONCILIATION_REQUIRED',
    'PERSON_LEGACY_RECONCILIATION_REQUIRED suffix', 'UNEXPECTED_STORAGE_FAILURE'])('propagates page RPC error %s instead of treating it as a readiness status', async message => {
    const error = { code: 'XX000', message };
    const fixture = boundary({ readiness: ABSENT, rpcError: { name: 'list_readable_person_identities', error } });
    await expect(createEntityEvidenceRepository(fixture.db).loadPublishedPersonSources(() => {})).rejects.toMatchObject({
      message: 'PERSON_PUBLICATION_PAGE_UNAVAILABLE', cause: expect.objectContaining(error),
    });
  });

  it.each([{ code: '42P01', message: 'person-only relation missing' },
    { code: '22P02', message: 'unexpected person-only UUID failure' },
    { code: 'XX000', message: 'unexpected person-only storage failure' }])
  ('contains a supplied person-page transport failure in combined scanning while strict enumeration rejects: $code', async error => {
    const fixture = boundary({ readiness: READY, rpcError: { name: 'list_readable_person_identities', error } });
    await expect(createEntityEvidenceRepository(fixture.db).loadPublishedPersonSources(() => {}))
      .rejects.toMatchObject({ message: 'PERSON_PUBLICATION_PAGE_UNAVAILABLE', cause: expect.objectContaining(error) });
    const connector = await createPublishedCorpusConnector(fixture.db, NOW + 60000);
    // The exception text is reduced to an allowlisted code with an opaque correlation id.
    const status = { state: 'unavailable', revision: null, reason: 'PERSON_READ_FAILED',
      operatorDiagnostic: { sqlstate: error.code, message: 'PERSON_READ_FAILED', correlationId: expect.stringMatching(/^[0-9a-f-]{36}$/u) } };
    expect(connector.personReadiness).toEqual(status);
    expect(connector.inventory).toHaveLength(controls.identities.length);
    expect(connector.inventory.every(row => ![LEGACY_ID, STALE_ID, UNREVIEWED_ID,
      ...controls.people.map(person => person.corrections[0].binding.entityId)].includes(row.canonicalId))).toBe(true);
    expect(await connector.connect([controls.sources[0]]))
      .toEqual({ observations: 1, inserted: 1, unchanged: 0, deferred: 0, personReadiness: status });
    const readable = await nonpersonReaderResults(fixture);
    expect(JSON.stringify(readable)).toBe(JSON.stringify(await nonpersonReaderResults(boundary({ readiness: ABSENT }))));
    expect(JSON.stringify(readable)).not.toContain(error.message);
    expect(JSON.stringify(readable)).not.toContain('operatorDiagnostic');
  });

  it.each(['PERSON_LEGACY_RECONCILIATION_REQUIRED', 'prefix PERSON_LEGACY_RECONCILIATION_REQUIRED',
    'PERSON_LEGACY_RECONCILIATION_REQUIRED suffix', 'UNEXPECTED_STORAGE_FAILURE'])('propagates readiness RPC error %s with its original cause', async message => {
    const error = { code: 'P0001', message };
    const fixture = boundary({ readiness: READY, rpcError: { name: 'person_publication_readiness', error } });
    const repository = createEntityEvidenceRepository(fixture.db);
    await expect(repository.getPersonReadiness()).rejects.toMatchObject({
      message: 'PERSON_READINESS_UNAVAILABLE', cause: expect.objectContaining(error),
    });
    await expect(repository.loadIdentitySource(personIdentityKey(controls.people[0].corrections[0].binding.entityId))).rejects.toMatchObject({
      // Only a known failure code survives into the diagnostic; unknown codes and surrounding text are dropped.
      message: 'PERSON_READ_UNAVAILABLE', diagnostic: { sqlstate: error.code,
        message: PERSON_FAILURE_CODES.includes(message) ? message : 'PERSON_READ_FAILED', reader: 'find_person_entity_register_names_result' },
    });
    expect(fixture.calls.some(call => call.name === 'find_person_entity_register_names_result')).toBe(true);
  });

  it.each([{ unexpectedPersonRows: true }, { invalidOwner: true }])('rejects inconsistent accepted-person page ownership/state %j', async corruption => {
    const fixture = boundary({ readiness: corruption.invalidOwner ? READY : ABSENT, ...corruption });
    await expect(createEntityEvidenceRepository(fixture.db).loadPublishedPersonSources(() => {})).rejects.toThrow('PERSON_PUBLICATION_PAGE_INVALID');
  });

  it('rejects an unsupported readiness payload rather than silently withholding the population', async () => {
    const fixture = boundary({ readiness: READY, invalidReadiness: true });
    await expect(createEntityEvidenceRepository(fixture.db).loadPublishedPersonSources(() => {})).rejects.toThrow();
  });

  it.each(['invalid-key', 'invalid-canonical-id', 'unsupported-reason', 'negative-count', 'fractional-count',
    'count-below-page', 'duplicate-key', 'out-of-order', 'wrong-cursor', 'empty-cursor-page', 'incomplete-fields',
    'has-more-without-cursor', 'cursor-without-has-more'])
  ('rejects malformed per-person diagnostics: %s', async corruption => {
    const legacy = { identityKey: personIdentityKey(LEGACY_ID), canonicalId: LEGACY_ID,
      reason: 'PERSON_LEGACY_RECONCILIATION_REQUIRED' };
    const stale = { identityKey: personIdentityKey(STALE_ID), canonicalId: STALE_ID,
      reason: 'PERSON_IDENTITY_PROOF_STALE' };
    const cases: Record<string, NonNullable<BoundaryOptions['diagnosticsPayload']>> = {
      'invalid-key': { diagnostics: [{ ...legacy, identityKey: 'not-a-digest' }], diagnosticCount: 1, nextDiagnosticCursor: null },
      'invalid-canonical-id': { diagnostics: [{ ...legacy, canonicalId: 'not-a-uuid' }], diagnosticCount: 1, nextDiagnosticCursor: null },
      'unsupported-reason': { diagnostics: [{ ...legacy, reason: 'UNKNOWN_IDENTITY_REASON' }], diagnosticCount: 1, nextDiagnosticCursor: null },
      'negative-count': { diagnostics: [legacy], diagnosticCount: -1, nextDiagnosticCursor: null },
      'fractional-count': { diagnostics: [legacy], diagnosticCount: 1.5, nextDiagnosticCursor: null },
      'count-below-page': { diagnostics: [legacy], diagnosticCount: 0, nextDiagnosticCursor: null },
      'duplicate-key': { diagnostics: [legacy, legacy], diagnosticCount: 2, nextDiagnosticCursor: null },
      'out-of-order': { diagnostics: [legacy, stale].sort((left, right) => right.identityKey.localeCompare(left.identityKey)),
        diagnosticCount: 2, nextDiagnosticCursor: null },
      'wrong-cursor': { diagnostics: [legacy], diagnosticCount: 2, nextDiagnosticCursor: stale.identityKey },
      'empty-cursor-page': { diagnostics: [], diagnosticCount: 1, nextDiagnosticCursor: legacy.identityKey },
      'incomplete-fields': { diagnostics: [legacy] },
      'has-more-without-cursor': { diagnostics: [legacy], diagnosticCount: 1, nextDiagnosticCursor: null, hasMoreDiagnostics: true },
      'cursor-without-has-more': { diagnostics: [legacy], diagnosticCount: 2, nextDiagnosticCursor: legacy.identityKey, hasMoreDiagnostics: false },
    };
    const fixture = boundary({ readiness: READY, diagnosticsPayload: cases[corruption] });
    await expect(createEntityEvidenceRepository(fixture.db).getPersonReadiness()).rejects.toThrow();
    await expect(createEntityEvidenceRepository(fixture.db).loadPublishedPersonSources(() => {})).rejects.toThrow();
    await expect(createEntityEvidenceRepository(fixture.db).prefetchQuery('Jane Civic')).rejects.toThrow();
  });

  it('rejects identity-specific legacy issues presented as a global unreconciled state', () => {
    expect(personReadinessSchema.safeParse({ state: 'unreconciled', revision: null,
      reason: 'PERSON_LEGACY_RECONCILIATION_REQUIRED' }).success).toBe(false);
  });

  it.each([{ emptyReadyPage: true }, { emptyFinalProbe: true }])('rejects a ready population with empty positive results %j', async corruption => {
    const fixture = boundary({ readiness: READY, ...corruption });
    await expect(createEntityEvidenceRepository(fixture.db).loadPublishedPersonSources(() => {})).rejects.toThrow('PERSON_PUBLICATION_PAGE_INVALID');
  });

  it.each([{ emptyReadyPage: true }, { emptyFinalProbe: true }])
  ('never lets X diagnostics mask an empty positive accepted population %j', async corruption => {
    const fixture = boundary({ readiness: mixedReadiness(), mixedPopulation: true, ...corruption });
    await expect(createEntityEvidenceRepository(fixture.db).loadPublishedPersonSources(() => {}))
      .rejects.toThrow('PERSON_PUBLICATION_PAGE_INVALID');
  });

  it('rejects emitted accepted rows when readiness explicitly declares no accepted identities', async () => {
    const fixture = boundary({ readiness: { ...READY, acceptedCount: 0 } });
    await expect(createEntityEvidenceRepository(fixture.db).loadPublishedPersonSources(() => {}))
      .rejects.toThrow('PERSON_PUBLICATION_PAGE_INVALID');
  });

  it('permits an explicit zero accepted count with blocked-identity diagnostics and no accepted rows', async () => {
    const readiness = personReadinessSchema.parse({ ...READY, acceptedCount: 0,
      diagnostics: [{ identityKey: personIdentityKey(LEGACY_ID), canonicalId: LEGACY_ID,
        reason: 'PERSON_IDENTITY_PUBLICATION_MISMATCH' }], diagnosticCount: 1, nextDiagnosticCursor: null });
    const fixture = boundary({ readiness, emptyReadyPage: true });
    expect(await createEntityEvidenceRepository(fixture.db).loadPublishedPersonSources(() => {}))
      .toEqual({ sources: [], revision: '2', readiness });
  });

  it('propagates unexpected snapshot RPC failures with their original cause', async () => {
    const identity = controls.selected[0];
    const error = { code: 'XX000', message: 'snapshot failure' };
    const fixture = boundary({ readiness: ABSENT, rpcError: { name: 'load_entity_query_context_v2', error } });
    await expect(createEntityEvidenceRepository(fixture.db).prefetchQuery('', undefined, [identity.canonicalId]))
      .rejects.toMatchObject({ message: 'QUERY_CONTEXT_READ_FAILED', cause: expect.objectContaining(error) });
    await expect(createRequestConnectionRepository(fixture.db, [identity.canonicalId]).lookupEntityEvidence(identity.canonicalId))
      .rejects.toMatchObject({ message: 'QUERY_CONTEXT_READ_FAILED', cause: expect.objectContaining(error) });
  });

  it('withholds expired query snapshots without returning cached evidence', async () => {
    const identity = controls.selected[0], fixture = boundary({ readiness: ABSENT, expiredSnapshot: true });
    const repository = createEntityEvidenceRepository(fixture.db);
    await repository.prefetchQuery('', undefined, [identity.canonicalId]);
    expect(() => repository.connectionReader()).toThrow('QUERY_CONTEXT_UNAVAILABLE');
    await expect(createRequestConnectionRepository(fixture.db, [identity.canonicalId]).lookupEntityEvidence(identity.canonicalId))
      .rejects.toThrow('QUERY_CONTEXT_UNAVAILABLE');
  });

  it('propagates nonperson binding integrity failures before a connector can accept passages', async () => {
    const fixture = boundary({ readiness: ABSENT, invalidBinding: true });
    await expect(createPublishedCorpusConnector(fixture.db, NOW + 60000)).rejects.toThrow('CONNECTION_BINDING_CONFLICT');
  });

  it('rejects a changed final revision without returning a mixed inventory or retrying', async () => {
    const fixture = boundary({ readiness: READY, finalRevision: '3' });
    await expect(createEntityEvidenceRepository(fixture.db).loadPublishedPersonSources(() => {})).rejects.toThrow('PERSON_PUBLICATION_CHANGED');
    expect(fixture.calls.filter(call => call.name === 'list_readable_person_identities')).toHaveLength(2);
    expect(fixture.calls.some(call => call.name === 'store_evidence_connections')).toBe(false);
  });
});
