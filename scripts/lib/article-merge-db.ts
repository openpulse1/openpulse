import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

export class ArticleMergeError extends Error {
  constructor(readonly code: 'LOCAL_DATABASE_REQUIRED' | 'SAME_DATABASE' | 'INVALID_MODE' | 'PLAN_HASH_REQUIRED'
    | 'CONFIRMATION_REQUIRED' | 'DATABASE_ERROR' | 'SCHEMA_MISMATCH' | 'PLAN_CHANGED' | 'INSERT_MISMATCH') {
    super(code);
    this.name = 'ArticleMergeError';
  }
}

export function localDatabase(value: string | undefined) {
  const url = value ? URL.parse(value) : null;
  const database = url?.pathname.slice(1);
  if (!url || !['postgres:', 'postgresql:'].includes(url.protocol) || url.hostname !== '127.0.0.1'
    || url.port === '0' || url.href.includes('?') || url.href.includes('#') || !url.username
    || !database || !/^[a-zA-Z0-9_.-]+$/u.test(database)) {
    throw new ArticleMergeError('LOCAL_DATABASE_REQUIRED');
  }

  try {
    const user = decodeURIComponent(url.username);
    const password = decodeURIComponent(url.password);
    if (user.includes('\0') || password.includes('\0')) throw new Error();
    return { database, port: url.port || '5432', user, password };
  } catch {
    throw new ArticleMergeError('LOCAL_DATABASE_REQUIRED');
  }
}

type Connection = ReturnType<typeof localDatabase>;

export function databaseIdentity(connection: Connection) {
  return { host: '127.0.0.1', port: connection.port, database: connection.database, user: connection.user };
}

type Pending = { lines: string[]; resolve: (rows: string[]) => void; reject: (error: Error) => void };
const endOfQuery = '__ARTICLE_MERGE_QUERY_COMPLETE__';

export function openDatabase(connection: Connection) {
  const child = spawn('/usr/bin/psql', [
    '--no-psqlrc', '--quiet', '--tuples-only', '--no-align', '--no-password', '--set=ON_ERROR_STOP=1',
  ], {
    stdio: ['pipe', 'pipe', 'ignore'],
    env: {
      NODE_ENV: process.env.NODE_ENV ?? 'development', LC_ALL: 'C',
      PGHOST: '127.0.0.1', PGHOSTADDR: '127.0.0.1',
      PGDATABASE: connection.database, PGPORT: connection.port, PGUSER: connection.user,
      PGPASSWORD: connection.password, PGPASSFILE: '/dev/null', PGCONNECT_TIMEOUT: '5',
      PGSSLMODE: 'disable', PGGSSENCMODE: 'disable', PGCLIENTENCODING: 'UTF8',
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
