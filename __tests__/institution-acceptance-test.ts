/** Run the isolated database and final-request acceptance suite. No production credentials are used. */
import { spawnSync } from 'node:child_process';
if (!process.env.ENTITY_TEST_CONTAINER) throw new Error('ENTITY_TEST_CONTAINER_REQUIRED');
const result = spawnSync(process.execPath, ['node_modules/vitest/vitest.mjs', 'run', '__tests__/institution-end-to-end.test.ts', '--maxWorkers=1'], { stdio: 'inherit', env: process.env });
process.exitCode = result.status ?? 1;
