import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createClient } from '@supabase/supabase-js';
import { prepareAppointmentEvidence } from '@/lib/entities/appointment-evidence-package';
import { parseParliamentMembers, PARLIAMENT_POLICY } from '@/lib/entities/connectors/parliament';
import { buildAuthorityBinding } from '@/lib/entities/connections';
import { authorityKey, verifiedProfileProjection } from '@/lib/entities/discovery';
import { normalizeEntityName } from '@/lib/ai/entity-name-matcher';
import { createEntityEvidenceRepository } from '@/lib/entities/repository';
import type { IdentitySource } from '@/lib/entities/evidence';

export const appointmentNow = Date.parse('2026-10-14T01:00:00Z');
export const appointmentEntityId = '11111111-1111-4111-8111-111111111111';
function capture(name: string) {
  const path = resolve(__dirname, name);
  const { sourceUrl, sourceSha256, retrievedAt } = JSON.parse(readFileSync(path + '.meta.json', 'utf8'));
  return { sourceUrl, sourceSha256, retrievedAt, raw: readFileSync(path + '.html', 'utf8') };
}
export function appointmentHarness(slug = 'schreiber') {
  const sources = { biography: capture('government-' + slug), profile: capture('profile-' + slug),
    members: capture('parliament-members'), ministers: capture('parliament-ministers'), parties: capture('parliament-parties') };
  const proof = prepareAppointmentEvidence(sources, appointmentNow);
  const collection = parseParliamentMembers(sources.members.raw, sources.members.retrievedAt);
  const record = collection.snapshot.records.find(record => record.authorityId === proof.authorityId)!;
  const existing = [{ id: appointmentEntityId, name: proof.name, type: 'person', authorityKeys: [proof.identityKey] }];
  const identity: IdentitySource = { snapshot: collection.snapshot, policy: PARLIAMENT_POLICY, receipt: collection.receipt, existing, recordId: record.recordId };
  const profile = verifiedProfileProjection(identity.snapshot, identity.policy, identity.receipt, identity.existing, identity.recordId, appointmentNow)!;
  const binding = buildAuthorityBinding(identity, appointmentEntityId, appointmentNow);
  const state = { revoked: false, rows: [{ id: proof.packageSha256, entity_id: appointmentEntityId, identity_key: proof.identityKey, body: proof }], fail: false };
  const calls: string[] = [];
  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input)); const table = url.pathname.split('/').at(-1)!;
    calls.push(table);
    if (state.fail) return Response.json({ message: 'failure' }, { status: 500 });
    const references = collection.snapshot.records.map(member => ({
      identity_key: authorityKey(collection.snapshot.registerId, member.authorityId), record_id: member.recordId,
      normalized_name: normalizeEntityName(member.name), version_id: collection.receipt.snapshotSha256,
    }));
    const args = init?.body ? JSON.parse(String(init.body)) : {};
    const personResult = { rows: [], readiness: { state: 'not_requested', revision: null, reason: null }, diagnostic: null };
    const canonicalRows = existing.map(row => ({ id: row.id, name: row.name, type: row.type, authority_keys: row.authorityKeys }));
    if (table === 'find_nonperson_entity_register_names' || table === 'find_entity_register_names') {
      return Response.json(state.revoked ? [] : references.filter(reference =>
        args.p_names?.includes(reference.normalized_name) || args.p_identity === reference.identity_key)
        .sort((left, right) => left.normalized_name.localeCompare(right.normalized_name) || left.identity_key.localeCompare(right.identity_key)).slice(0, 51));
    }
    if (table === 'find_person_entity_register_names_result' || table === 'lookup_person_entity_evidence_result') return Response.json(personResult);
    if (table === 'find_entity_canonical_identities') return Response.json(args.p_identity_key === proof.identityKey ? canonicalRows : []);
    if (table === 'entity_register_versions') {
      if (url.searchParams.get('select') === 'register_id') return Response.json({ register_id: collection.snapshot.registerId });
      if (url.searchParams.get('select') === 'collection') return Response.json({ collection });
      throw new Error('UNEXPECTED_REGISTER_VERSION_SELECT');
    }
    if (table === 'entity_register_heads') return Response.json(null);
    if (table === 'load_entity_query_context_v2') {
      const matches = state.revoked ? [] : references.filter(reference => args.p_names.includes(reference.normalized_name)
        || args.p_entity_ids.includes(appointmentEntityId) && reference.identity_key === proof.identityKey);
      const selected = matches.length > 0;
      const ownsBinding = matches.some(reference => reference.identity_key === proof.identityKey);
      return Response.json({ version: 'entity-query-context-v1', observedAt: new Date(Date.now()).toISOString(),
        personReadiness: personResult.readiness,
        references: selected ? references.map(reference => ({ ...reference, register_id: collection.snapshot.registerId })) : [],
        heads: selected ? [{ register_id: collection.snapshot.registerId, version_id: collection.receipt.snapshotSha256, revoked: false }] : [],
        archives: selected && !args.p_archive_versions.includes(collection.receipt.snapshotSha256)
          ? [{ id: collection.receipt.snapshotSha256, collection }] : [],
        canonicals: matches.map(reference => ({ identityKey: reference.identity_key,
          rows: reference.identity_key === proof.identityKey ? canonicalRows : [] })),
        bindings: ownsBinding ? [{ body: binding, identity_key: proof.identityKey, register_id: collection.snapshot.registerId }] : [],
        evidence: [], sources: [],
      });
    }
    if (table === 'entity_authority_bindings') return Response.json([{ body: binding }]);
    if (table === 'lookup_nonperson_entity_evidence' || table === 'lookup_entity_evidence') return Response.json([]);
    if (table === 'entity_appointment_claims') return Response.json(state.rows);
    if (table === 'store_entity_appointment_claim') {
      const body = JSON.parse(String(init?.body));
      if (body.p_package.packageSha256 !== proof.packageSha256) throw new Error('WRONG_PACKAGE');
      return Response.json({ id: proof.packageSha256, replayed: false });
    }
    throw new Error('UNEXPECTED_DATABASE_REQUEST:' + table);
  };
  const db = createClient('https://database.test', 'fixture', { global: { fetch: transport }, auth: { persistSession: false } });
  return { db, repository: createEntityEvidenceRepository(db), profile, proof, identity, collection, binding, state, calls, transport };
}
