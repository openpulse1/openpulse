import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

// Loads ONLY the gated dateline new-data capture. Separate from vitest.config.mts:
// no offline guard (the read needs a connection) and no other spec, so an
// ordinary offline run can never reach production.
export default defineConfig({
  root: resolve(__dirname, '../../..'),
  resolve: { alias: { '@': resolve(__dirname, '../../../../..') } },
  test: { environment: 'node', include: ['experiments/dateline-lead-v1/new-data/snapshot.live.test.ts'], testTimeout: 120_000 },
});
