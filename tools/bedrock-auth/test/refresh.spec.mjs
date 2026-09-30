import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { refreshEnvSnapshot } from '../refresh.mjs';

const auth = {
  profile: 'openpulse-bedrock', region: 'us-east-1',
  provideToken: async () => 'fixture-renewed',
  expiresAt: () => '2026-10-01T00:00:00.000Z',
};

async function fixture(t, original) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'bedrock-env-test-'));
  t.after(() => fs.rm(directory, { recursive: true }));
  await fs.writeFile(path.join(directory, '.env.local'), original);
  return directory;
}

test('preserves a manually saved key unless replacement is explicit', async t => {
  const original = 'KEEP=value\nAWS_BEARER_TOKEN_BEDROCK=fixture-manual\n';
  const directory = await fixture(t, original);
  let calls = 0;
  await assert.rejects(refreshEnvSnapshot({ directory, auth: {
    ...auth, provideToken: async () => { calls += 1; return 'unexpected'; },
  } }), /BEDROCK_SAVED_KEY_REQUIRES_EXPLICIT_REPLACEMENT/);
  assert.equal(calls, 0);
  assert.equal(await fs.readFile(path.join(directory, '.env.local'), 'utf8'), original);
});

test('explicit replacement removes shadowing entries and preserves unrelated values', async t => {
  const directory = await fixture(t, '# retained\nKEEP=value\nAWS_BEARER_TOKEN_BEDROCK=first\nBEDROCK_API_KEY=old\nAWS_BEARER_TOKEN_BEDROCK=last\n');
  await refreshEnvSnapshot({ directory, auth, replaceSaved: true });
  const target = path.join(directory, '.env.local');
  const result = await fs.readFile(target, 'utf8');
  assert.ok(result.startsWith('# retained\nKEEP=value\n'));
  assert.equal(result.match(/^AWS_BEARER_TOKEN_BEDROCK=/gm).length, 1);
  assert.ok(result.includes('AWS_BEARER_TOKEN_BEDROCK=fixture-renewed\n'));
  assert.ok(!result.includes('BEDROCK_API_KEY='));
  assert.ok(result.includes('BEDROCK_TOKEN_SOURCE=aws-cli:openpulse-bedrock\n'));
  assert.equal((await fs.stat(target)).mode & 0o777, 0o600);
  await refreshEnvSnapshot({ directory, auth });
  assert.equal(await fs.readFile(target, 'utf8'), result);
});

test('refuses to shadow a key in the base environment', async t => {
  const directory = await fixture(t, 'KEEP=value\n');
  await fs.writeFile(path.join(directory, '.env'), 'AWS_BEARER_TOKEN_BEDROCK=fixture-base\n');
  await assert.rejects(refreshEnvSnapshot({ directory, auth }), /BEDROCK_KEY_IN_BASE_ENV/);
  assert.equal(await fs.readFile(path.join(directory, '.env.local'), 'utf8'), 'KEEP=value\n');
});

test('a concurrent edit prevents overwriting the environment snapshot', async t => {
  const directory = await fixture(t, 'KEEP=original\n');
  const target = path.join(directory, '.env.local');
  await assert.rejects(refreshEnvSnapshot({ directory, auth: {
    ...auth, provideToken: async () => {
      await fs.writeFile(target, 'KEEP=concurrent\n');
      return 'fixture-renewed';
    },
  } }), /ENV_CHANGED_DURING_REFRESH/);
  assert.equal(await fs.readFile(target, 'utf8'), 'KEEP=concurrent\n');
  assert.deepEqual((await fs.readdir(directory)).sort(), ['.env.local']);
});
