import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBedrockAuth } from '../provider.mjs';

test('refreshes session credentials and bearer token before expiry, sharing concurrent work', async () => {
  let clock = Date.parse('2026-09-30T00:00:00Z');
  let loads = 0;
  let tokens = 0;
  const auth = createBedrockAuth({
    now: () => clock,
    loadCredentials: async () => ({ accessKeyId: `id-${++loads}`, secretAccessKey: 'secret', sessionToken: 'session', expiration: new Date(clock + 900_000) }),
    generateToken: async config => { assert.ok(config.expiresInSeconds < 900); return `token-${++tokens}`; },
  });
  assert.deepEqual(await Promise.all([auth.provideToken(), auth.provideToken()]), ['token-1', 'token-1']);
  clock += 60_000;
  assert.equal(await auth.provideToken(), 'token-1');
  assert.equal(loads, 1);
  clock += 600_000;
  assert.equal(await auth.provideToken(), 'token-2');
  assert.equal(loads, 2);
  assert.equal((await auth.provideCredentials()).accessKeyId, 'id-2');
});

test('refuses expired credentials and recovers after a renewed login', async () => {
  const clock = Date.now();
  let renewed = false;
  const auth = createBedrockAuth({
    now: () => clock,
    loadCredentials: async () => ({ accessKeyId: 'id', secretAccessKey: 'secret', sessionToken: 'session', expiration: new Date(clock + (renewed ? 900_000 : -1)) }),
    generateToken: async () => 'renewed',
  });
  await assert.rejects(auth.provideToken(), /AWS_LOGIN_REFRESH_REQUIRED/);
  renewed = true;
  assert.equal(await auth.provideToken(), 'renewed');
});
