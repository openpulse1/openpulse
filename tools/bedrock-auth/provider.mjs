import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { getToken } from '@aws/bedrock-token-generator';

const execute = promisify(execFile);

async function exportLoginCredentials() {
  const { stdout } = await execute('aws', ['configure', 'export-credentials', '--format', 'process'], {
    timeout: 30_000, maxBuffer: 64 * 1024,
  });
  const value = JSON.parse(stdout);
  return {
    accessKeyId: value.AccessKeyId,
    secretAccessKey: value.SecretAccessKey,
    sessionToken: value.SessionToken,
    expiration: new Date(value.Expiration),
  };
}

/** Call before each request. The same credentials provider supports signed APIs. */
export function createBedrockAuth({
  region = 'eu-central-1',
  loadCredentials = exportLoginCredentials,
  generateToken = getToken,
  now = Date.now,
} = {}) {
  let credentials;
  let credentialsPending;
  let token;
  let tokenExpires = 0;
  let tokenPending;

  async function provideCredentials() {
    if (credentials && credentials.expiration.getTime() - now() > 300_000) return credentials;
    if (!credentialsPending) {
      credentialsPending = loadCredentials().then(value => {
        if (!value.accessKeyId || !value.secretAccessKey || !value.sessionToken ||
          !Number.isFinite(value.expiration?.getTime()) || value.expiration.getTime() - now() <= 300_000) {
          throw new Error('AWS_LOGIN_REFRESH_REQUIRED');
        }
        credentials = value;
        return value;
      }).finally(() => { credentialsPending = undefined; });
    }
    return credentialsPending;
  }

  async function provideToken() {
    if (token && tokenExpires - now() > 300_000) return token;
    if (!tokenPending) {
      tokenPending = (async () => {
        const value = await provideCredentials();
        const seconds = Math.min(43_200, Math.floor((value.expiration.getTime() - now()) / 1000) - 60);
        const generated = await generateToken({ credentials: value, region, expiresInSeconds: seconds });
        token = generated;
        tokenExpires = now() + seconds * 1000;
        return generated;
      })().finally(() => { tokenPending = undefined; });
    }
    return tokenPending;
  }

  return { region, provideCredentials, provideToken, expiresAt: () => new Date(tokenExpires).toISOString() };
}

export const bedrockAuth = createBedrockAuth();
