import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { normalizeEntityName } from '@/lib/ai/entity-name-matcher';
import { sha256, authorityKey } from '@/lib/entities/discovery';
import { PARLIAMENT_MEMBERS_URL, parseParliamentMembers } from '@/lib/entities/connectors/parliament';
import { preparePublication, serializePublication, type PublicationInput, type CanonicalEntity } from '@/lib/entities/publication-package';
import { buildPublicationRequest, type PublicationReceipt } from '@/lib/entities/publication-publisher';

/** All collection clocks in this fixture are synthetic controls, never fresh official-source receipts. */
export function publicationFixture(options: { now?: number; canonical?: CanonicalEntity[]; raw?: string; retrievedAt?: string; implementation?: string } = {}) {
  const now = options.now ?? Date.now();
  const raw = options.raw ?? readFileSync(resolve(__dirname, '../entity-publication/minimal-capture.html'), 'utf8');
  const collection = parseParliamentMembers(raw, options.retrievedAt ?? new Date(now - 3_600_000).toISOString());
  const input: PublicationInput = { registerCaptures: [{ raw, sourceUrl: PARLIAMENT_MEMBERS_URL,
    retrievedAt: collection.snapshot.retrievedAt, sourceSha256: collection.receipt.sourceSha256,
    snapshotSha256: collection.receipt.snapshotSha256, revoked: false }],
    canonicalEntities: options.canonical ?? [], observations: [], sourceRecords: [], inputFiles: [],
    policy: { registerId: 'za-parliament-members', maxAgeDays: 7, enabled: true },
    implementationSha256: options.implementation ?? sha256('synthetic-publication-implementation') };
  const result = preparePublication(input, now);
  const proof = { input, files: serializePublication(result) };
  const request = buildPublicationRequest(proof, input.implementationSha256, now);
  const names = collection.snapshot.records.map(record => ({ recordId: record.recordId,
    identityKey: authorityKey(collection.snapshot.registerId, record.authorityId), normalizedName: normalizeEntityName(record.name) }));
  return { now, input, result, proof, request, names };
}
export function receiptFor(fixture: ReturnType<typeof publicationFixture>, replayed = false): PublicationReceipt {
  return { id: fixture.request.publicationHash, publicationHash: fixture.request.publicationHash,
    manifest: fixture.result.manifest, entitiesInserted: fixture.result.manifest.expectedCanonicalState.proposedEntities,
    bindingsInserted: fixture.result.bindings.length, bindingsReused: 0, connectionsInserted: 0,
    createdAt: new Date(fixture.now).toISOString(), replayed };
}
