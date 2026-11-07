import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

// Loads ONLY the gated production-read runner. Deliberately separate from
// vitest.config.mts: no offline guard (the read needs a connection), and no
// other spec, so an ordinary offline run can never reach production.
export default defineConfig({
  root: resolve(__dirname, '../..'),
  resolve: { alias: { '@': resolve(__dirname, '../../../..') } },
  test: { environment: 'node', include: ['prospective-v1/capture/read-only-snapshot.live.spec.ts'], testTimeout: 120_000 },
});
