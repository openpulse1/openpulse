import { executePublication, loadPublicationReceipt, verifyPublicationForPublish,
  type PublicationProof, type PublicationTransport } from './publication-publisher';

/** Shared service adapter; every execution rebuilds source proof before making a write request. */
export function createPublicationPublisher(db: PublicationTransport) {
  return {
    verify(proof: PublicationProof, implementationSha256: string, now?: number) {
      return verifyPublicationForPublish(proof, implementationSha256, now);
    },
    execute(proof: PublicationProof, implementationSha256: string, now?: number) {
      return executePublication(db, proof, implementationSha256, now);
    },
    recover(hash: string) { return loadPublicationReceipt(db, hash); },
  };
}
