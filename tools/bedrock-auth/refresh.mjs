import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { bedrockAuth } from './provider.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));

export async function refreshEnvSnapshot({ directory = root, auth = bedrockAuth, replaceSaved = false } = {}) {
  const envPath = path.join(directory, '.env.local');
  // A later-created local snapshot must not shadow an explicitly saved key.
  const baseEnv = await fs.readFile(path.join(directory, '.env'), 'utf8').catch(error => {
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
  const savedLines = original.split('\n');
  const managedSource = savedLines.some(line => line.trim() === `BEDROCK_TOKEN_SOURCE=aws-cli:${auth.profile}`);
  const savedToken = savedLines.some(line => /^\s*(?:export\s+)?(?:AWS_BEARER_TOKEN_BEDROCK|BEDROCK_API_KEY)\s*=/.test(line));
  if (savedToken && !managedSource && !replaceSaved) throw new Error('BEDROCK_SAVED_KEY_REQUIRES_EXPLICIT_REPLACEMENT');
  const token = await auth.provideToken();
  const values = {
    AWS_BEARER_TOKEN_BEDROCK: token,
    AWS_REGION: auth.region,
    BEDROCK_REGION: auth.region,
    BEDROCK_AWS_PROFILE: auth.profile,
    BEDROCK_TOKEN_EXPIRES_AT: auth.expiresAt(),
    BEDROCK_TOKEN_SOURCE: `aws-cli:${auth.profile}`,
  };
  const lines = original.split(/(?<=\n)/).filter(line => {
    const key = /^\s*(?:export\s+)?([A-Z_][A-Z0-9_]*)\s*=/.exec(line)?.[1];
    return key !== 'BEDROCK_API_KEY' && !Object.hasOwn(values, key ?? '');
  });
  const base = lines.join('');
  const updated = base + (base.endsWith('\n') ? '' : '\n') +
    Object.entries(values).map(([key, value]) => `${key}=${value}\n`).join('');
  const temporary = path.join(directory, `.env.local.bedrock-${randomUUID()}`);
  try {
    await fs.writeFile(temporary, updated, { mode: 0o600, flag: 'wx' });
    if (await fs.readFile(envPath, 'utf8') !== original) throw new Error('ENV_CHANGED_DURING_REFRESH');
    await fs.rename(temporary, envPath);
  } finally {
    await fs.unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
  return { saved: '.env.local', region: auth.region, profile: auth.profile, expiresAt: auth.expiresAt() };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  refreshEnvSnapshot({ replaceSaved: process.argv.includes('--replace-snapshot') }).then(result => {
    console.log(JSON.stringify(result));
  }).catch(error => {
    let message = 'BEDROCK_REFRESH_FAILED: check AWS login and file access';
    if (error.code === 'ENOENT') message = 'ENV_FILE_MISSING';
    if (error.message === 'BEDROCK_KEY_IN_BASE_ENV') {
      message = 'BEDROCK_KEY_IN_BASE_ENV: local token refresh would override the key in .env; use the renewable client directly';
    }
    if (error.message === 'BEDROCK_SAVED_KEY_REQUIRES_EXPLICIT_REPLACEMENT') {
      message = 'BEDROCK_SAVED_KEY_REQUIRES_EXPLICIT_REPLACEMENT: use --replace-snapshot to replace an existing manually saved key';
    }
    if (error.message === 'BEDROCK_SCOPED_RUNTIME_ROLE_REQUIRED') message = error.message;
    console.error(message);
    process.exitCode = 1;
  });
}
