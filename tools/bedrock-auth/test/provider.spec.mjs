import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBedrockAuth, createCliCredentialLoader } from '../provider.mjs';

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

test('loads temporary credentials from the explicit runtime profile', async () => {
  const calls = [];
  const load = createCliCredentialLoader({ executeFile: async (command, args) => {
    assert.equal(command, 'aws');
    assert.deepEqual(args.slice(0, 2), ['--profile', 'openpulse-bedrock']);
    calls.push(args);
    return { stdout: JSON.stringify(args.includes('get-caller-identity') ? {
      Arn: 'arn:aws:sts::123456789012:assumed-role/OpenPulseBedrockRuntime/test',
    } : {
      AccessKeyId: 'fixture-id', SecretAccessKey: 'fixture-secret', SessionToken: 'fixture-session',
      Expiration: '2026-10-01T00:00:00Z',
    }) };
  } });
  const credentials = await load();
  assert.equal(credentials.accessKeyId, 'fixture-id');
  assert.equal(credentials.expiration.toISOString(), '2026-10-01T00:00:00.000Z');
  assert.equal(calls.length, 2);
});

test('rejects root and unrelated roles before exporting credentials', async () => {
  for (const Arn of [
    'arn:aws:iam::123456789012:root',
    'arn:aws:sts::123456789012:assumed-role/Administrator/test',
    'arn:aws:iam::123456789012:user/runtime',
  ]) {
    let calls = 0;
    const load = createCliCredentialLoader({ executeFile: async (_command, args) => {
      assert.ok(args.includes('get-caller-identity'));
      calls += 1;
      return { stdout: JSON.stringify({ Arn }) };
    } });
    await assert.rejects(load(), /BEDROCK_SCOPED_RUNTIME_ROLE_REQUIRED/);
    assert.equal(calls, 1);
  }
});
