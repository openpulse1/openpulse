import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';
import { D0_AGENT_CONTEXT_SHA256 } from './src/config';

const REPO = resolve(__dirname, '../..');
const D0_ID = resolve(__dirname, '.d0/agent-context.ts');
const D0_FROZEN = resolve(__dirname, 'frozen/d0-agent-context.ts.txt');

/** D0 is the released agent-context source, frozen as a file and admitted only
 *  if its content still matches the hash recorded when it was frozen. */
function loadD0(): string {
  const bytes = readFileSync(D0_FROZEN);
  const digest = createHash('sha256').update(bytes).digest('hex');
  if (digest !== D0_AGENT_CONTEXT_SHA256) throw new Error(`D0_SOURCE_MISMATCH: ${digest} != ${D0_AGENT_CONTEXT_SHA256}`);
  return bytes.toString('utf8');
}

export default defineConfig({
  root: __dirname,
  plugins: [{
    name: 'openpulse-d0-agent-context',
    enforce: 'pre',
    resolveId(id: string) { return id === 'd0:agent-context' ? D0_ID : null; },
    load(id: string) { return id === D0_ID ? loadD0() : null; },
  }],
  resolve: { alias: { '@': REPO } },
  test: {
    globals: true,
    environment: 'node',
    include: ['validate/**/*.spec.ts', 'run/**/*.spec.ts', 'exploratory/**/*.spec.ts', 'experiments/**/*.spec.ts'],
    setupFiles: ['src/setup.ts'],
    testTimeout: 120_000,
  },
});
