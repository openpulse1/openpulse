import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { bedrockAuth } from './provider.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const envPath = path.join(root, '.env.local');

async function main() {
  // A later-created local snapshot must not shadow an explicitly saved key.
  const baseEnv = await fs.readFile(path.join(root, '.env'), 'utf8').catch(error => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  const hasSavedKey = baseEnv.split('\n').some(line => {
    const equals = line.indexOf('=');
    if (equals < 0) return false;
    const key = line.slice(0, equals).trim().replace(/^export\s+/, '');
    return key === 'AWS_BEARER_TOKEN_BEDROCK' || key === 'BEDROCK_API_KEY';
  });
  if (hasSavedKey) {
    throw new Error('BEDROCK_KEY_IN_BASE_ENV');
  }
  const original = await fs.readFile(envPath, 'utf8');
  const token = await bedrockAuth.provideToken();
  const values = {
    AWS_BEARER_TOKEN_BEDROCK: token,
    BEDROCK_API_KEY: token,
    AWS_REGION: bedrockAuth.region,
    BEDROCK_REGION: bedrockAuth.region,
    BEDROCK_TOKEN_EXPIRES_AT: bedrockAuth.expiresAt(),
  };
  const lines = original.split(/(?<=\n)/).filter(line => {
    const key = /^\s*(?:export\s+)?([A-Z_][A-Z0-9_]*)\s*=/.exec(line)?.[1];
    return !Object.hasOwn(values, key ?? '');
  });
  const base = lines.join('');
  const updated = base + (base.endsWith('\n') ? '' : '\n') +
    Object.entries(values).map(([key, value]) => `${key}=${value}\n`).join('');
  const temporary = path.join(root, `.env.local.bedrock-${randomUUID()}`);
  try {
    await fs.writeFile(temporary, updated, { mode: 0o600, flag: 'wx' });
    if (await fs.readFile(envPath, 'utf8') !== original) throw new Error('ENV_CHANGED_DURING_REFRESH');
    await fs.rename(temporary, envPath);
  } finally {
    await fs.unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
  console.log(JSON.stringify({ saved: '.env.local', region: bedrockAuth.region, expiresAt: bedrockAuth.expiresAt() }));
}

main().catch(error => {
  let message = 'BEDROCK_REFRESH_FAILED: check AWS login and file access';
  if (error.code === 'ENOENT') message = 'ENV_FILE_MISSING';
  if (error.message === 'BEDROCK_KEY_IN_BASE_ENV') {
    message = 'BEDROCK_KEY_IN_BASE_ENV: local token refresh would override the key in .env; use the renewable client directly';
  }
  console.error(message);
  process.exitCode = 1;
});
