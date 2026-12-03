import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getStorageBackend, localStorageConfig } from '@/lib/storage/backend';
import { openLocalOfficialArchive } from '@/lib/storage/local-official';

const link = vi.hoisted(() => vi.fn<typeof import('node:fs/promises').link>());
vi.mock('node:fs/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:fs/promises')>(), link,
}));

const bytes = Buffer.from('%PDF-1.7 fixture original');
const hash = createHash('sha256').update(bytes).digest('hex');
const key = 'sha256/' + hash + '.pdf';
let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'official-archive-'));
  for (const name of ['VERCEL', 'VERCEL_ENV', 'VERCEL_URL', 'OPENPULSE_AZURE_BACKEND', 'OFFICIAL_OCR_ENABLED',
    'DOCUMENT_WORKER_ENABLED', 'DATABASE_URL', 'PGRST_DB_URI', 'PGHOST', 'PGHOSTADDR']) {
    vi.stubEnv(name, undefined);
  }
  vi.stubEnv('OPENPULSE_STORAGE_BACKEND', 'local-disk');
  vi.stubEnv('OPENPULSE_LOCAL_STORAGE_ROOT', root);
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'http://127.0.0.1:54321');
  link.mockReset().mockImplementation((await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')).link);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

describe('local storage admission', () => {
  it('leaves the unset, Supabase and Azure defaults independent of local configuration', () => {
    vi.stubEnv('OPENPULSE_LOCAL_STORAGE_ROOT', 'relative');
    for (const [value, expected] of [[undefined, 'supabase'], ['supabase', 'supabase'], ['azure-blob', 'azure-blob']]) {
      vi.stubEnv('OPENPULSE_STORAGE_BACKEND', value);
      expect(getStorageBackend()).toBe(expected);
      expect(localStorageConfig()).toBeNull();
    }
  });

  it.each([
    ['VERCEL', '1', 'LOCAL_STORAGE_HOSTED'],
    ['VERCEL_ENV', 'preview', 'LOCAL_STORAGE_HOSTED'],
    ['VERCEL_URL', 'app.example', 'LOCAL_STORAGE_HOSTED'],
    ['OPENPULSE_AZURE_BACKEND', 'false', 'LOCAL_STORAGE_HOSTED'],
    ['OFFICIAL_OCR_ENABLED', 'true', 'LOCAL_STORAGE_OCR_DISABLED'],
    ['DOCUMENT_WORKER_ENABLED', 'true', 'LOCAL_STORAGE_OCR_DISABLED'],
    ['NEXT_PUBLIC_SUPABASE_URL', undefined, 'LOCAL_STORAGE_DATABASE_REQUIRED'],
    ['NEXT_PUBLIC_SUPABASE_URL', 'https://database.example', 'LOCAL_STORAGE_DATABASE_REQUIRED'],
    ['NEXT_PUBLIC_SUPABASE_URL', 'http://localhost:54321', 'LOCAL_STORAGE_DATABASE_REQUIRED'],
    ['NEXT_PUBLIC_SUPABASE_URL', 'http://127.1:54321', 'LOCAL_STORAGE_DATABASE_REQUIRED'],
    ['NEXT_PUBLIC_SUPABASE_URL', 'http://0x7f000001:54321', 'LOCAL_STORAGE_DATABASE_REQUIRED'],
    ['NEXT_PUBLIC_SUPABASE_URL', 'http://127.0.0.1@example.test', 'LOCAL_STORAGE_DATABASE_REQUIRED'],
    ['DATABASE_URL', 'postgres://user:fixture@database.example/db', 'LOCAL_STORAGE_DATABASE_REQUIRED'],
    ['PGRST_DB_URI', 'postgres://user:fixture@127.0.0.1/db?host=database.example', 'LOCAL_STORAGE_DATABASE_REQUIRED'],
    ['PGHOST', 'database.example', 'LOCAL_STORAGE_DATABASE_REQUIRED'],
    ['PGHOSTADDR', '::1', 'LOCAL_STORAGE_DATABASE_REQUIRED'],
    ['OPENPULSE_LOCAL_STORAGE_ROOT', undefined, 'LOCAL_STORAGE_ROOT_REQUIRED'],
    ['OPENPULSE_LOCAL_STORAGE_ROOT', 'relative/path', 'LOCAL_STORAGE_ROOT_REQUIRED'],
    ['OPENPULSE_LOCAL_STORAGE_ROOT', '/var/../tmp', 'LOCAL_STORAGE_ROOT_REQUIRED'],
  ])('refuses unsafe %s (%s)', (name, value, code) => {
    vi.stubEnv(name, value);
    expect(() => localStorageConfig()).toThrow(code);
  });

  it('allows only the configured database origin and disables redirects', async () => {
    const transport = vi.fn<typeof fetch>().mockResolvedValue(new Response());
    const { databaseFetch } = localStorageConfig()!;
    const guarded = databaseFetch(transport);
    await guarded('http://127.0.0.1:54321/rest/v1/official_document_versions');
    await expect(guarded(new Request('http://127.0.0.1:54322/rest/v1/'))).rejects.toThrow('LOCAL_STORAGE_DATABASE_REQUIRED');
    await expect(guarded('https://database.example/rest/v1/')).rejects.toThrow('LOCAL_STORAGE_DATABASE_REQUIRED');
    expect(transport).toHaveBeenCalledExactlyOnceWith(
      'http://127.0.0.1:54321/rest/v1/official_document_versions', { redirect: 'error' },
    );
  });
});

describe('local official originals', () => {
  const canonical = () => join(root, 'official-source-archive', key);

  it('requires a private root to already exist', async () => {
    await expect(openLocalOfficialArchive(join(root, 'missing'))).rejects.toThrow('LOCAL_ARCHIVE_UNAVAILABLE');
    await expect(stat(join(root, 'missing'))).rejects.toMatchObject({ code: 'ENOENT' });
    await chmod(root, 0o755);
    await expect(openLocalOfficialArchive(root)).rejects.toThrow('LOCAL_ARCHIVE_PERMISSIONS');
  });

  it.each(['../escape.pdf', '/escape.pdf', 'sha256/../x.pdf', 'sha256\\x.pdf', 'sha256/%2e%2e.pdf'])(
    'refuses an archive escape %j', async escape => {
      const archive = await openLocalOfficialArchive(root);
      await expect(archive.write(escape, bytes)).rejects.toThrow('LOCAL_ARCHIVE_KEY_INVALID');
      await expect(archive.read(escape, bytes.length)).rejects.toThrow('LOCAL_ARCHIVE_KEY_INVALID');
      expect(await readdir(root)).toEqual([]);
    },
  );

  it('refuses symlinks in the root path, bucket and sha256 directory', async () => {
    const real = join(root, 'real');
    await mkdir(real, { mode: 0o700 });
    await symlink(real, join(root, 'alias'));
    await expect(openLocalOfficialArchive(join(root, 'alias'))).rejects.toThrow('LOCAL_ARCHIVE_UNAVAILABLE');
    await mkdir(join(real, 'nested'), { mode: 0o700 });
    await expect(openLocalOfficialArchive(join(root, 'alias', 'nested'))).rejects.toThrow('LOCAL_ARCHIVE_UNAVAILABLE');

    const bucket = join(root, 'official-source-archive');
    await symlink(real, bucket);
    await expect((await openLocalOfficialArchive(root)).write(key, bytes)).rejects.toThrow('LOCAL_ARCHIVE_UNAVAILABLE');
    await rm(bucket);
    await mkdir(bucket, { mode: 0o700 });
    await symlink(real, join(bucket, 'sha256'));
    await expect((await openLocalOfficialArchive(root)).write(key, bytes)).rejects.toThrow('LOCAL_ARCHIVE_UNAVAILABLE');
    expect(await readdir(real)).toEqual(['nested']);
  });

  it('refuses a symlink in place of a PDF', async () => {
    const archive = await openLocalOfficialArchive(root);
    await archive.write(key, bytes);
    const other = join(root, 'other.pdf');
    await writeFile(other, bytes, { mode: 0o600 });
    await rm(canonical());
    await symlink(other, canonical());
    await expect(archive.read(key, bytes.length)).rejects.toThrow('LOCAL_ARCHIVE_UNAVAILABLE');
    await expect(archive.write(key, bytes)).rejects.toThrow('LOCAL_ARCHIVE_UNAVAILABLE');
  });

  it('preserves the bucket, key and bytes and treats the same object as a no-op', async () => {
    const archive = await openLocalOfficialArchive(root);
    expect(await archive.write(key, bytes)).toBe('created');
    const original = await stat(canonical());
    expect(original.mode & 0o777).toBe(0o600);
    for (const dir of ['official-source-archive', 'official-source-archive/sha256']) {
      expect((await stat(join(root, dir))).mode & 0o777).toBe(0o700);
    }
    expect(await archive.write(key, bytes)).toBe('exists');
    expect(await stat(canonical())).toMatchObject({ ino: original.ino, mtimeMs: original.mtimeMs });
    expect(await archive.read(key, bytes.length)).toEqual(bytes);
  });

  it('refuses different bytes without replacing an existing file', async () => {
    const archive = await openLocalOfficialArchive(root);
    await archive.write(key, bytes);
    const different = Buffer.alloc(bytes.length, 9);
    await expect(archive.write(key, different)).rejects.toThrow('LOCAL_ARCHIVE_INTEGRITY');
    expect(await readFile(canonical())).toEqual(bytes);
    await writeFile(canonical(), different);
    await expect(archive.write(key, bytes)).rejects.toThrow('LOCAL_ARCHIVE_INTEGRITY');
    expect(await readFile(canonical())).toEqual(different);
  });

  it('rejects wrong expected size and a same-size corruption on read', async () => {
    const archive = await openLocalOfficialArchive(root);
    await archive.write(key, bytes);
    await expect(archive.read(key, bytes.length + 1)).rejects.toThrow('LOCAL_ARCHIVE_INTEGRITY');
    await writeFile(canonical(), Buffer.alloc(bytes.length));
    await expect(archive.read(key, bytes.length)).rejects.toThrow('LOCAL_ARCHIVE_INTEGRITY');
  });

  it('leaves the canonical key absent on failure after preparing the temp file', async () => {
    const archive = await openLocalOfficialArchive(root);
    link.mockImplementationOnce(async temp => {
      expect(await readFile(temp)).toEqual(bytes);
      throw new Error('fixture failure before publish');
    });
    await expect(archive.write(key, bytes)).rejects.toThrow('LOCAL_ARCHIVE_UNAVAILABLE');
    await expect(stat(canonical())).rejects.toMatchObject({ code: 'ENOENT' });
    const directory = join(root, 'official-source-archive', 'sha256');
    expect(await readdir(directory)).toEqual([]);
    // A process that was killed before cleanup may leave a temporary name.
    await writeFile(join(directory, '.incoming-interrupted'), 'partial', { mode: 0o600 });
    expect(await archive.write(key, bytes)).toBe('created');
    expect(await archive.read(key, bytes.length)).toEqual(bytes);
  });

  it('publishes exactly once across concurrent writers with no partial reads', async () => {
    const archive = await openLocalOfficialArchive(root);
    const outcomes = await Promise.all(Array.from({ length: 8 }, async () => {
      const outcome = await archive.write(key, bytes);
      expect(await archive.read(key, bytes.length)).toEqual(bytes);
      return outcome;
    }));
    expect(outcomes.filter(result => result === 'created')).toHaveLength(1);
    expect(outcomes.filter(result => result === 'exists')).toHaveLength(7);
    expect(await readdir(join(root, 'official-source-archive', 'sha256'))).toEqual([hash + '.pdf']);
  });
});
