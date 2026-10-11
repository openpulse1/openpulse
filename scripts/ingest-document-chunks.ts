/** Portable chunk release intake. Dry runs never load credentials or change review gates. */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { loadDocumentChunkRelease, releaseHash } from './lib/document-chunk-release';
import { loadProductionDeps, preflightExecution, publishDocument, fingerprintReleaseCorpus, validatePreparedEnrichment, type ExecutionDeps } from './ingest-canonical-documents';
import { sealReviewedRows } from './lib/reviewed-row-chunks';
import { loadKnowledgeEnrichment } from './lib/knowledge-enrichment-package';

const receiptSchema = z.object({
  schema_version: z.literal('document_chunk_publication_receipt_v1'),
  release_sha256: z.string().regex(/^[a-f0-9]{64}$/), approval: z.literal('approved'),
  enrichment_sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  units: z.array(z.object({ id: z.string(), title: z.string(),
    disposition: z.enum(['new_ingest', 'repair_replace']),
    expected_target_digest: z.string().regex(/^[a-f0-9]{64}$/),
    expected_other_rows_digest: z.string().regex(/^[a-f0-9]{64}$/),
    expected_target_rows: z.number().int().nonnegative(),
    expected_other_rows: z.number().int().nonnegative(),
  })).min(1),
});

export async function runDocumentChunkIngestion(args: string[], loadDeps: () => Promise<ExecutionDeps> = loadProductionDeps): Promise<number> {
  try {
    const options = new Map<string, string>();
    for (const arg of args) {
      const match = /^(--release|--sha256|--unit|--receipt|--receipt-sha256|--enrichment|--enrichment-sha256)=(.+)$/.exec(arg);
      const key = match?.[1] ?? arg;
      if ((!match && !['--dry-run', '--execute'].includes(arg)) || options.has(key)) throw new Error('INVALID_OR_DUPLICATE_ARGUMENT');
      options.set(key, match?.[2] ?? 'true');
    }
    if (!options.has('--release') || !options.has('--sha256') || options.has('--dry-run') === options.has('--execute')) throw new Error('EXPLICIT_RELEASE_HASH_AND_MODE_REQUIRED');
    const execute = options.has('--execute');
    if (execute && (!options.has('--unit') || !options.has('--receipt') || !options.has('--receipt-sha256'))) throw new Error('EXACT_UNIT_AND_PUBLICATION_RECEIPT_REQUIRED');
    if (!execute && (options.has('--receipt') || options.has('--receipt-sha256'))) throw new Error('DRY_RUN_CANNOT_ACCEPT_PUBLICATION_RECEIPT');
    if (options.has('--enrichment') !== options.has('--enrichment-sha256') || (execute && !options.has('--enrichment'))) throw new Error('BOUND_ENRICHMENT_REQUIRED');
    const release = loadDocumentChunkRelease(options.get('--release')!, options.get('--sha256')!);
    const units = options.has('--unit') ? release.units.filter(u => u.id === options.get('--unit')) : release.units;
    if (!units.length) throw new Error('UNKNOWN_RELEASE_UNIT');
    const enrichment = options.has('--enrichment') ? await loadKnowledgeEnrichment(options.get('--enrichment')!,
      options.get('--enrichment-sha256')!, options.get('--release')!, options.get('--sha256')!, units.map(u => u.id)) : undefined;
    if (!execute) {
      const holds: Array<{source_id: string; reason: string}> = [];
      for (const u of units) {
        try {
          const prepared = release.prepare(u);
          prepared.enrichment = enrichment?.get(u.id);
          validatePreparedEnrichment(prepared);
        }
        catch (e) {
          const message = e instanceof Error ? e.message : String(e);
          if (!message.startsWith('PUBLICATION_SOURCE_URL_REQUIRED:')) throw e;
          if (!holds.some(h => h.source_id === u.sourceId)) holds.push({source_id: u.sourceId, reason: message});
        }
      }
      console.log(JSON.stringify({status: 'offline_chunk_integrity_pass', source_identities: new Set(units.map(u => u.identity)).size,
        ingestion_units: units.length, chunks: units.reduce((n,u) => n+u.chunks.length,0),
        duplicate_chunk_texts_preserved: units.reduce((n,u) => n+u.chunks.length,0) - new Set(units.flatMap(u => u.chunks.map(c => `${u.identity}:${c.hash}`))).size,
        max_chunks_per_unit: Math.max(...units.map(u => u.chunks.length)), publication_metadata_holds: holds,
        enrichment_units: enrichment?.size ?? 0,
        publication_approved: false, credential_loads: 0, database_calls: 0, embedding_calls: 0}, null, 2));
      return 0;
    }
    const receiptBytes = readFileSync(options.get('--receipt')!);
    if (releaseHash(receiptBytes) !== options.get('--receipt-sha256')) throw new Error('PUBLICATION_RECEIPT_HASH_MISMATCH');
    const receipt = receiptSchema.parse(JSON.parse(receiptBytes.toString('utf8')));
    if (receipt.release_sha256 !== options.get('--sha256') || new Set(receipt.units.map(u => u.id)).size !== receipt.units.length) throw new Error('PUBLICATION_RECEIPT_RELEASE_MISMATCH');
    if (receipt.enrichment_sha256 !== options.get('--enrichment-sha256')) throw new Error('ENRICHMENT_NOT_APPROVED');
    const u = units[0]; const permission = receipt.units.find(p => p.id === u.id);
    if (!permission || permission.title !== u.title) throw new Error('UNIT_NOT_APPROVED');
    const p = release.prepare(u);
    p.enrichment = enrichment!.get(u.id)!;
    validatePreparedEnrichment(p);
    p.row.review_approval = 'approved'; p.row.retrieval_eligibility = 'eligible';
    p.row.ingestion_disposition = permission.disposition;
    sealReviewedRows(p);
    const deps = await loadDeps();
    deps.fingerprint ??= fingerprintReleaseCorpus;
    const before = await preflightExecution(deps.supabase, p, deps.fingerprint);
    if (before.target.digest !== permission.expected_target_digest || before.others.digest !== permission.expected_other_rows_digest
      || before.target.rows !== permission.expected_target_rows || before.others.rows !== permission.expected_other_rows) throw new Error('PUBLICATION_CORPUS_DRIFT');
    if (permission.disposition === 'new_ingest' && before.target.rows > 0) throw new Error('NEW_INGEST_TARGET_ALREADY_EXISTS');
    if (permission.disposition === 'repair_replace' && before.target.rows === 0) throw new Error('REPAIR_TARGET_MISSING');
    const result = await publishDocument(p, deps, before);
    console.log(JSON.stringify({status: 'promoted', unit: u.id, run: result.runId, chunks: p.chunks.length}));
    return 0;
  } catch (e) {
    console.error('[document-chunks]', e instanceof Error ? e.message : String(e)); return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runDocumentChunkIngestion(process.argv.slice(2)).then(code => { process.exitCode = code; });
}
