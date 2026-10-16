import { describe, expect, it, vi } from 'vitest';
import { buildPublicationRequest, executePublication, loadPublicationReceipt, verifyPublicationForPublish } from '@/lib/entities/publication-publisher';
import { publicationArtifact, publicationHash, serializePublication } from '@/lib/entities/publication-package';
import { sha256 } from '@/lib/entities/discovery';
import { publicationFixture, receiptFor } from './fixtures/entity-publication-publisher/cases';

describe('source-proven publication', () => {
  it('rebuilds the actual package and keeps its full publication hash', () => {
    const f = publicationFixture();
    expect(verifyPublicationForPublish(f.proof, f.input.implementationSha256, f.now)).toEqual(f.result);
    expect(f.request.publicationHash).toBe(publicationHash(f.result));
    expect(f.request.publicationHash).not.toBe(sha256(f.result.manifest.inputSha256 + f.input.implementationSha256));
  });
  it('rejects fabricated source claims even after all artifact hashes are recomputed', () => {
    const f = publicationFixture();
    f.result.catalog[0].profile!.evidence.recordText = 'Fabricated source affiliation';
    f.result.bindings[0].evidence.recordText = 'Fabricated source affiliation';
    let files = serializePublication(f.result);
    for (const file of ['catalog.jsonl', 'bindings.jsonl'] as const) {
      f.result.manifest.outputs.files[file] = publicationArtifact(files.get(file)!, f.result.manifest.outputs.files[file].rows);
    }
    files = serializePublication(f.result);
    expect(() => verifyPublicationForPublish({ input: f.input, files }, f.input.implementationSha256, f.now)).toThrow('PUBLICATION_PROOF_MISMATCH');
  });
  it.each(['canonical', 'capture', 'implementation', 'expiry'])('rejects changed %s before any database request', async target => {
    const f = publicationFixture(); const rpc = vi.fn();
    if (target === 'canonical') f.input.canonicalEntities.push({ id: '11111111-1111-4111-8111-111111111111', name: 'Another Person', type: 'person' });
    if (target === 'capture') f.input.registerCaptures[0].raw += 'changed';
    const implementation = target === 'implementation' ? sha256('changed') : f.input.implementationSha256;
    const now = target === 'expiry' ? f.now + 8 * 86400000 : f.now;
    await expect(executePublication({ rpc }, f.proof, implementation, now)).rejects.toThrow();
    expect(rpc).not.toHaveBeenCalled();
  });
  it('preserves industry and null metadata in the complete canonical census', () => {
    const canonical = [{ id: '11111111-1111-4111-8111-111111111111', name: 'Mining', type: 'industry' as const, metadata: null }];
    const f = publicationFixture({ canonical });
    expect(JSON.parse(f.request.canonicalJson)).toEqual(canonical);
    expect(f.result.bindings).toHaveLength(2);
  });
  it('rejects a revoked register even when it has no publishable rows', () => {
    const f = publicationFixture();
    f.input.registerCaptures[0].revoked = true;
    expect(() => buildPublicationRequest(f.proof, f.input.implementationSha256, f.now)).toThrow();
  });
  it('returns the durable database receipt including its original commit time', async () => {
    const f = publicationFixture(); const receipt = receiptFor(f); const rpc = vi.fn().mockResolvedValue({ data: receipt, error: null });
    expect(await executePublication({ rpc }, f.proof, f.input.implementationSha256, f.now)).toEqual(receipt);
    expect(rpc).toHaveBeenCalledWith('publish_entity_publication', { p_request: f.request });
  });
  it('reports a lost response as unknown and recovers the complete committed receipt', async () => {
    const f = publicationFixture(); const receipt = receiptFor(f, true);
    const rpc = vi.fn().mockRejectedValueOnce(new Error('response lost')).mockResolvedValueOnce({ data: receipt, error: null });
    await expect(executePublication({ rpc }, f.proof, f.input.implementationSha256, f.now)).rejects.toThrow(`PUBLICATION_OUTCOME_UNKNOWN:${f.request.publicationHash}`);
    expect(await loadPublicationReceipt({ rpc }, f.request.publicationHash)).toEqual(receipt);
  });
  it.each(['hash', 'counts', 'manifest'])('rejects a mismatched %s in a database receipt', async target => {
    const f = publicationFixture(); const receipt = receiptFor(f);
    if (target === 'hash') receipt.publicationHash = sha256('wrong');
    if (target === 'counts') receipt.entitiesInserted++;
    if (target === 'manifest') receipt.manifest = { ...receipt.manifest, implementationSha256: sha256('wrong') };
    await expect(executePublication({ rpc: vi.fn().mockResolvedValue({ data: receipt, error: null }) }, f.proof,
      f.input.implementationSha256, f.now)).rejects.toThrow();
  });
  it('does not convert a database conflict into an invented success receipt', async () => {
    const f = publicationFixture();
    await expect(executePublication({ rpc: vi.fn().mockResolvedValue({ data: null, error: { message: 'PUBLICATION_CANONICAL_CHANGED' } }) },
      f.proof, f.input.implementationSha256, f.now)).rejects.toThrow('PUBLICATION_FAILED');
  });
  it('distinguishes missing, failed and malformed recovery', async () => {
    const hash = sha256('receipt');
    expect(await loadPublicationReceipt({ rpc: vi.fn().mockResolvedValue({ data: null, error: null }) }, hash)).toBeNull();
    await expect(loadPublicationReceipt({ rpc: vi.fn().mockResolvedValue({ data: null, error: { message: 'offline' } }) }, hash)).rejects.toThrow('PUBLICATION_RECOVERY_FAILED');
    await expect(loadPublicationReceipt({ rpc: vi.fn().mockResolvedValue({ data: {}, error: null }) }, hash)).rejects.toThrow();
  });
});
