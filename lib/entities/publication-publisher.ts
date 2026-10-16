import { z } from 'zod';
import { stableJson } from './discovery';
import { parseParliamentMembers } from './connectors/parliament';
import { preparePublication, publicationHash, publicationInputSchema, publicationManifestSchema,
  verifyPublicationFiles, PUBLICATION_FILES, type PublicationInput } from './publication-package';

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const count = z.number().int().nonnegative();
export interface PublicationProof {
  files: ReadonlyMap<string, string>;
  input: PublicationInput;
}
export interface PublicationTransport {
  rpc(name: string, args: Record<string, unknown>): PromiseLike<{ data: unknown; error: { message: string } | null }>;
}
export const publicationReceiptSchema = z.object({
  id: digest, publicationHash: digest, manifest: publicationManifestSchema,
  entitiesInserted: count, bindingsInserted: count, bindingsReused: count, connectionsInserted: count,
  createdAt: z.iso.datetime({ offset: true }), replayed: z.boolean(),
}).strict();
export type PublicationReceipt = z.infer<typeof publicationReceiptSchema>;

/** Rebuild every claim from the frozen raw captures and current source export. */
export function verifyPublicationForPublish(proof: PublicationProof, implementationSha256: string, now = Date.now()) {
  const input = publicationInputSchema.parse(proof.input);
  if (input.implementationSha256 !== implementationSha256) throw new Error('PUBLICATION_IMPLEMENTATION_CHANGED');
  const result = verifyPublicationFiles(proof.files, implementationSha256, now);
  const expected = preparePublication(input, now);
  if (publicationHash(expected) !== publicationHash(result)) throw new Error('PUBLICATION_PROOF_MISMATCH');
  return result;
}

/** The database receives the exact artifact bytes and the complete expected canonical census. */
export function buildPublicationRequest(proof: PublicationProof, implementationSha256: string, now = Date.now()) {
  const result = verifyPublicationForPublish(proof, implementationSha256, now);
  const input = publicationInputSchema.parse(proof.input);
  const head = [...input.registerCaptures].sort((a, b) => Date.parse(b.retrievedAt) - Date.parse(a.retrievedAt))[0];
  if (head.revoked || !input.policy.enabled) throw new Error('REGISTER_NOT_PUBLISHABLE');
  const collection = parseParliamentMembers(head.raw, head.retrievedAt);
  const request = { publicationHash: publicationHash(result), manifest: result.manifest, canonicalJson: stableJson(input.canonicalEntities), collection,
    files: Object.fromEntries(PUBLICATION_FILES.map(file => [file, proof.files.get(file)!])) };
  if (Buffer.byteLength(JSON.stringify(request)) > 64 * 1024 * 1024) throw new Error('PUBLICATION_REQUEST_TOO_LARGE');
  return request;
}
export type PublicationRequest = ReturnType<typeof buildPublicationRequest>;

function checkedReceipt(data: unknown, hash: string) {
  const receipt = publicationReceiptSchema.parse(data);
  if (receipt.id !== hash || receipt.publicationHash !== hash) throw new Error('PUBLICATION_RECEIPT_MISMATCH');
  const outputs = receipt.manifest.outputs;
  if (receipt.entitiesInserted !== receipt.manifest.expectedCanonicalState.proposedEntities
    || receipt.bindingsInserted + receipt.bindingsReused !== outputs.bindingCount
    || receipt.connectionsInserted !== outputs.connectionCount) throw new Error('PUBLICATION_RECEIPT_COUNT_MISMATCH');
  return receipt;
}

/** Missing and failed recovery are distinct; receipts retain their database commit time and manifest. */
export async function loadPublicationReceipt(db: PublicationTransport, hash: string): Promise<PublicationReceipt | null> {
  digest.parse(hash);
  const { data, error } = await db.rpc('get_publication_receipt', { p_publication_hash: hash });
  if (error) throw new Error('PUBLICATION_RECOVERY_FAILED', { cause: error });
  return data === null ? null : checkedReceipt(data, hash);
}

export async function executePublication(db: PublicationTransport, proof: PublicationProof, implementationSha256: string,
  now = Date.now()): Promise<PublicationReceipt> {
  const request = buildPublicationRequest(proof, implementationSha256, now);
  let response: Awaited<ReturnType<PublicationTransport['rpc']>>;
  try { response = await db.rpc('publish_entity_publication', { p_request: request }); }
  catch (cause) { throw new Error(`PUBLICATION_OUTCOME_UNKNOWN:${request.publicationHash}`, { cause }); }
  if (response.error) {
    const code = /\b(?:PUBLICATION|CANONICAL|CONFLICTING|INVALID)_[A-Z_]+\b/.exec(response.error.message)?.[0] ?? 'DATABASE_ERROR';
    throw new Error(`PUBLICATION_FAILED:${code}`, { cause: response.error });
  }
  const receipt = checkedReceipt(response.data, request.publicationHash);
  if (stableJson(receipt.manifest) !== stableJson(request.manifest)) throw new Error('PUBLICATION_RECEIPT_MANIFEST_MISMATCH');
  return receipt;
}
