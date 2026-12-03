export type StorageBackend = 'supabase' | 'azure-blob' | 'local-disk';

export function getStorageBackend(): StorageBackend {
  const backend = process.env.OPENPULSE_STORAGE_BACKEND;
  if (backend === undefined || backend === 'supabase') return 'supabase';
  if (backend === 'azure-blob' || backend === 'local-disk') return backend;
  throw new Error('INVALID_STORAGE_BACKEND');
}

function requireLoopbackUrl(value: string | undefined, protocol: 'http' | 'postgres'): URL {
  const prefix = protocol === 'http' ? /^https?:\/\/127\.0\.0\.1(?=[:/]|$)/u
    : /^postgres(?:ql)?:\/\/(?:[^/?#@]*@)?127\.0\.0\.1(?=[:/]|$)/u;
  const url = value !== undefined && prefix.test(value) ? URL.parse(value) : null;
  if (!url || url.hostname !== '127.0.0.1' || url.hash
    || (protocol === 'http' && (url.username || url.password || url.search))
    || (protocol === 'postgres' && [...url.searchParams.keys()].some(key => /^(host|hostaddr|service)$/iu.test(key)))) {
    throw new Error('LOCAL_STORAGE_DATABASE_REQUIRED');
  }
  return url;
}

/** Local collection may only use the loopback database gateway. */
export function localStorageConfig() {
  if (process.env.OPENPULSE_STORAGE_BACKEND !== 'local-disk') return null;
  if (['VERCEL', 'VERCEL_ENV', 'VERCEL_URL', 'OPENPULSE_AZURE_BACKEND'].some(name => process.env[name] !== undefined)) {
    throw new Error('LOCAL_STORAGE_HOSTED');
  }
  if (process.env.OFFICIAL_OCR_ENABLED === 'true' || process.env.DOCUMENT_WORKER_ENABLED === 'true') {
    throw new Error('LOCAL_STORAGE_OCR_DISABLED');
  }

  const origin = requireLoopbackUrl(process.env.NEXT_PUBLIC_SUPABASE_URL, 'http').origin;
  for (const name of ['DATABASE_URL', 'PGRST_DB_URI']) {
    if (process.env[name] !== undefined) requireLoopbackUrl(process.env[name], 'postgres');
  }
  for (const name of ['PGHOST', 'PGHOSTADDR']) {
    if (process.env[name] !== undefined && process.env[name] !== '127.0.0.1') {
      throw new Error('LOCAL_STORAGE_DATABASE_REQUIRED');
    }
  }

  const root = process.env.OPENPULSE_LOCAL_STORAGE_ROOT;
  if (!root?.startsWith('/') || root.includes('\0') || root.split('/').some(part => part === '..' || part === '.')) {
    throw new Error('LOCAL_STORAGE_ROOT_REQUIRED');
  }
  return {
    root,
    databaseFetch(transport: typeof fetch = fetch): typeof fetch {
      return async (input, init) => {
        const url = URL.parse(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        if (!url || url.origin !== origin || url.username || url.password) {
          throw new Error('LOCAL_STORAGE_DATABASE_REQUIRED');
        }
        return transport(input, { ...init, redirect: 'error' });
      };
    },
  };
}
