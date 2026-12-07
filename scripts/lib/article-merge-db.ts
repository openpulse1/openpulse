import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

export class ArticleMergeError extends Error {
  constructor(readonly code: 'LOCAL_DATABASE_REQUIRED' | 'SAME_DATABASE' | 'INVALID_MODE' | 'PLAN_HASH_REQUIRED'
    | 'CONFIRMATION_REQUIRED' | 'DATABASE_ERROR' | 'SCHEMA_MISMATCH' | 'PLAN_CHANGED' | 'INSERT_MISMATCH'
    | 'AZURE_TARGET_REQUIRED' | 'AZURE_TLS_REQUIRED' | 'AZURE_PASSWORD_REQUIRED' | 'INVALID_RECEIPT'
    | 'RECEIPT_REQUIRED' | 'RECEIPT_WRITE_FAILED' | 'RECEIPT_BUSY' | 'MISSING_TARGET_FEED'
    | 'FEED_IDENTITY_CONFLICT' | 'MISSING_TARGET_ROWS') {
    super(code);
    this.name = 'ArticleMergeError';
  }
}

const LOOPBACK = '127.0.0.1';
const AZURE_HOST = 'pg-openpulse-primary-prod.postgres.database.azure.com';
const SYSTEM_CA_BUNDLE = '/etc/ssl/certs/ca-certificates.crt';

export function localDatabase(value: string | undefined) {
  const url = value ? URL.parse(value) : null;
  const database = url?.pathname.slice(1);
  if (!url || !['postgres:', 'postgresql:'].includes(url.protocol) || url.hostname !== LOOPBACK
    || url.port === '0' || url.href.includes('?') || url.href.includes('#') || !url.username
    || !database || !/^[a-zA-Z0-9_.-]+$/u.test(database)) {
    throw new ArticleMergeError('LOCAL_DATABASE_REQUIRED');
  }

  try {
    const user = decodeURIComponent(url.username);
    const password = decodeURIComponent(url.password);
    if (user.includes('\0') || password.includes('\0')) throw new Error();
    return { host: LOOPBACK, database, port: url.port || '5432', user, password } as const;
  } catch {
    throw new ArticleMergeError('LOCAL_DATABASE_REQUIRED');
  }
}

export function azureDatabase(value: string | undefined, password: string | undefined, sslMode: string | undefined) {
  const url = value ? URL.parse(value) : null;
  if (!url || !['postgres:', 'postgresql:'].includes(url.protocol) || url.hostname !== AZURE_HOST
    || (url.port !== '' && url.port !== '5432') || url.pathname !== '/openpulse'
    || !url.username || url.password || url.href.includes('#')) {
    throw new ArticleMergeError('AZURE_TARGET_REQUIRED');
  }

  const options = [...url.searchParams];
  if ((sslMode !== undefined && sslMode !== 'verify-full')
    || options.length > 1 || options.some(([key, setting]) => key !== 'sslmode' || setting !== 'verify-full')) {
    throw new ArticleMergeError('AZURE_TLS_REQUIRED');
  }
  if (!password?.trim() || password.includes('\0')) throw new ArticleMergeError('AZURE_PASSWORD_REQUIRED');

  try {
    const user = decodeURIComponent(url.username);
    if (!user || user.includes('\0')) throw new Error();
    return { host: AZURE_HOST, database: 'openpulse', port: '5432', user, password } as const;
  } catch {
    throw new ArticleMergeError('AZURE_TARGET_REQUIRED');
  }
}

export type MergeConnection = ReturnType<typeof localDatabase> | ReturnType<typeof azureDatabase>;

export function databaseIdentity(connection: MergeConnection) {
  return { host: connection.host, port: connection.port, database: connection.database, user: connection.user };
}

type Pending = { lines: string[]; resolve: (rows: string[]) => void; reject: (error: Error) => void };
const endOfQuery = '__ARTICLE_MERGE_QUERY_COMPLETE__';

export function openDatabase(connection: MergeConnection) {
  const local = connection.host === LOOPBACK;
  const child = spawn('/usr/bin/psql', [
    '--no-psqlrc', '--quiet', '--tuples-only', '--no-align', '--no-password', '--set=ON_ERROR_STOP=1',
  ], {
    stdio: ['pipe', 'pipe', 'ignore'],
    env: {
      NODE_ENV: process.env.NODE_ENV ?? 'development', LC_ALL: 'C',
      PGHOST: connection.host,
      ...(local ? { PGHOSTADDR: LOOPBACK } : { PGSSLROOTCERT: SYSTEM_CA_BUNDLE }),
      PGDATABASE: connection.database, PGPORT: connection.port, PGUSER: connection.user,
      PGPASSWORD: connection.password, PGPASSFILE: '/dev/null', PGCONNECT_TIMEOUT: '5',
      PGSSLMODE: local ? 'disable' : 'verify-full', PGGSSENCMODE: 'disable', PGCLIENTENCODING: 'UTF8',
    },
  });
  const output = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let pending: Pending | undefined;
  let finished = false;

  function fail() {
    finished = true;
    pending?.reject(new ArticleMergeError('DATABASE_ERROR'));
    pending = undefined;
  }

  child.on('error', fail);
  child.stdin.on('error', fail);
  const closed = new Promise<void>(resolve => child.once('close', () => {
    fail();
    output.close();
    resolve();
  }));

  output.on('line', line => {
    if (!pending) return;
    if (line === endOfQuery) {
      const response = pending;
      pending = undefined;
      response.resolve(response.lines);
    } else {
      pending.lines.push(line);
    }
  });

  function execute(sql: string): Promise<string[]> {
    if (finished || pending) return Promise.reject(new ArticleMergeError('DATABASE_ERROR'));
    return new Promise((resolve, reject) => {
      pending = { lines: [], resolve, reject };
      child.stdin.write(sql + '\n\\echo ' + endOfQuery + '\n');
    });
  }

  return {
    execute,
    async rows<T>(sql: string): Promise<T[]> {
      return (await execute(sql)).map(line => JSON.parse(line) as T);
    },
    async close() {
      // PostgreSQL rolls back an open transaction when its session disconnects.
      child.stdin.end();
      await closed;
    },
  };
}

export type MergeDatabase = ReturnType<typeof openDatabase>;
