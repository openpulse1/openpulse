/** Execute the canonical path using a separately reviewed, hash-pinned batch. */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadReviewedBatch } from './lib/reviewed-document-batch';
import { loadProductionDeps, runCanonicalIngestion, type RunnerEnvironment } from './ingest-canonical-documents';

export async function runReviewedIngestion(argv: string[], loadDeps: RunnerEnvironment['loadExecutionDeps'] = loadProductionDeps): Promise<number> {
  try {
    const options = new Map<string, string>();
    const canonical: string[] = [];
    for (const arg of argv) {
      const match = /^(--manifest|--manifest-sha256)=(.+)$/.exec(arg);
      if (!match) { canonical.push(arg); continue; }
      if (options.has(match[1])) throw new Error(`DUPLICATE_OPTION: ${match[1]}`);
      options.set(match[1], match[2]);
    }
    if (!options.has('--manifest') || !options.has('--manifest-sha256')) {
      throw new Error('--manifest=PATH and --manifest-sha256=REVIEWED_SHA256 are required');
    }
    const batch = loadReviewedBatch(options.get('--manifest')!, options.get('--manifest-sha256')!);
    // Default dry-run scope is this batch, never all other eligible register rows.
    if (!canonical.some(a => a.startsWith('--source-id=')) && !canonical.includes('--execute')) {
      canonical.push(...batch.sourceIds.map(id => `--source-id=${id}`));
    }
    return await runCanonicalIngestion(canonical, {
      readRegister: () => batch.registerText,
      prepareSource: row => batch.prepare(row),
      loadExecutionDeps: loadDeps,
    });
  } catch (error) {
    console.error('[ingest-reviewed]', error instanceof Error ? error.message : String(error));
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runReviewedIngestion(process.argv.slice(2)).then(code => { process.exitCode = code; });
}
