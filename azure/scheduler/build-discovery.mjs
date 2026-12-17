import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const result = await build({
  absWorkingDir: root,
  entryPoints: ['azure/scheduler/src/functions/entityDiscoveryWorker.ts', 'azure/scheduler/src/functions/entityReviewAdmission.ts'],
  outdir: 'azure/scheduler/dist/src/functions',
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node22',
  external: ['@azure/functions'],
  define: { 'import.meta.url': 'discoveryBundleUrl' },
  banner: { js: 'const discoveryBundleUrl = require("node:url").pathToFileURL(__filename).href;' },
  tsconfig: 'tsconfig.json',
  write: false,
  metafile: true,
});

const inputs = Object.keys(result.metafile.inputs);
if (inputs.some(path => /(?:^|\/)(?:next|@supabase|@clerk)\/|^(?:app|pages)\/|^lib\/(?:supabase|auth)\//u.test(path))) {
  throw new Error('DISCOVERY_BUNDLE_SERVER_DEPENDENCY');
}
for (const file of result.outputFiles) await writeFile(file.path, file.contents);
