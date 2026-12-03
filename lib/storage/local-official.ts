import { constants } from 'node:fs';
import { link, mkdir, open, unlink, type FileHandle } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { MAX_REMOTE_DOCUMENT_BYTES } from '@/lib/knowledge/limits';

export const OFFICIAL_ARCHIVE_BUCKET = 'official-source-archive';

type ArchiveErrorCode = 'LOCAL_STORAGE_ROOT_REQUIRED' | 'LOCAL_ARCHIVE_UNAVAILABLE'
  | 'LOCAL_ARCHIVE_PERMISSIONS' | 'LOCAL_ARCHIVE_KEY_INVALID' | 'LOCAL_ARCHIVE_INTEGRITY';

class ArchiveError extends Error {
  constructor(code: ArchiveErrorCode) {
    super(code);
  }
}

export interface LocalOfficialArchive {
  write(key: string, bytes: Buffer): Promise<'created' | 'exists'>;
  read(key: string, size: number): Promise<Buffer>;
}

const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const tempFlags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;

// Linux directory descriptors keep each next lookup anchored to the directory we opened.
function inside(directory: FileHandle, name: string): string {
  return '/proc/self/fd/' + directory.fd + '/' + name;
}

function isFsError(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

async function archiveOperation<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof ArchiveError) throw error;
    throw new ArchiveError('LOCAL_ARCHIVE_UNAVAILABLE');
  }
}

async function requirePrivate(handle: FileHandle, mode: number) {
  const info = await handle.stat();
  if (info.uid !== process.getuid?.() || (info.mode & 0o7777) !== mode) {
    throw new ArchiveError('LOCAL_ARCHIVE_PERMISSIONS');
  }
  return info;
}

async function withDirectories<T>(
  root: string, openArchive: boolean, create: boolean, work: (directory: FileHandle) => Promise<T>,
): Promise<T> {
  if (process.platform !== 'linux') throw new ArchiveError('LOCAL_ARCHIVE_UNAVAILABLE');
  const parts = root.split('/').filter(Boolean);
  if (!root.startsWith('/') || root.includes('\0') || parts.some(part => part === '.' || part === '..')) {
    throw new ArchiveError('LOCAL_STORAGE_ROOT_REQUIRED');
  }
  const handles: FileHandle[] = [];
  try {
    let directory = await open('/', directoryFlags);
    handles.push(directory);
    for (const part of parts) {
      directory = await open(inside(directory, part), directoryFlags);
      handles.push(directory);
    }
    await requirePrivate(directory, 0o700);
    if (openArchive) {
      for (const part of [OFFICIAL_ARCHIVE_BUCKET, 'sha256']) {
        const path = inside(directory, part);
        if (create) {
          try { await mkdir(path, { mode: 0o700 }); }
          catch (error) { if (!isFsError(error, 'EEXIST')) throw error; }
        }
        const child = await open(path, directoryFlags);
        handles.push(child);
        await requirePrivate(child, 0o700);
        if (create) await directory.sync();
        directory = child;
      }
    }
    return await work(directory);
  } finally {
    await Promise.all(handles.map(handle => handle.close()));
  }
}

function objectName(key: string) {
  const match = /^sha256\/([a-f0-9]{64})\.pdf$/u.exec(key);
  if (!match || match[0] !== key) throw new ArchiveError('LOCAL_ARCHIVE_KEY_INVALID');
  return { name: match[1] + '.pdf', hash: match[1] };
}

function checkSize(size: number): void {
  if (!Number.isSafeInteger(size) || size < 1 || size > MAX_REMOTE_DOCUMENT_BYTES) {
    throw new ArchiveError('LOCAL_ARCHIVE_INTEGRITY');
  }
}

function checkHash(bytes: Buffer, hash: string): void {
  if (createHash('sha256').update(bytes).digest('hex') !== hash) {
    throw new ArchiveError('LOCAL_ARCHIVE_INTEGRITY');
  }
}

async function readObject(path: string, size: number, hash: string): Promise<Buffer> {
  const file = await open(path, readFlags);
  try {
    const info = await requirePrivate(file, 0o600);
    if (!info.isFile() || info.size !== size) throw new ArchiveError('LOCAL_ARCHIVE_INTEGRITY');
    const buffer = Buffer.alloc(size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset !== size) throw new ArchiveError('LOCAL_ARCHIVE_INTEGRITY');
    const bytes = buffer.subarray(0, size);
    checkHash(bytes, hash);
    return bytes;
  } finally {
    await file.close();
  }
}

async function existingMatches(path: string, bytes: Buffer, hash: string): Promise<boolean> {
  try {
    if (!(await readObject(path, bytes.length, hash)).equals(bytes)) throw new ArchiveError('LOCAL_ARCHIVE_INTEGRITY');
    return true;
  } catch (error) {
    if (isFsError(error, 'ENOENT')) return false;
    throw error;
  }
}

async function publish(directory: FileHandle, name: string, bytes: Buffer, hash: string): Promise<'created' | 'exists'> {
  const path = inside(directory, name);
  if (await existingMatches(path, bytes, hash)) {
    await directory.sync();
    return 'exists';
  }

  const temp = inside(directory, '.incoming-' + randomUUID());
  const file = await open(temp, tempFlags, 0o600);
  try {
    try {
      await file.chmod(0o600);
      await file.writeFile(bytes);
      await file.sync();
    } finally {
      await file.close();
    }
    try {
      // A hard link publishes the complete inode atomically and fails if the name exists.
      await link(temp, path);
    } catch (error) {
      if (!isFsError(error, 'EEXIST') || !await existingMatches(path, bytes, hash)) throw error;
      return 'exists';
    }
    return 'created';
  } finally {
    await unlink(temp);
    await directory.sync();
  }
}

/** The archive stores original PDFs with the cloud bucket and content-addressed key. */
export async function openLocalOfficialArchive(root: string): Promise<LocalOfficialArchive> {
  await archiveOperation(() => withDirectories(root, false, false, async () => {}));
  return {
    async write(key, input) {
      const { name, hash } = objectName(key);
      checkSize(input.length);
      const bytes = Buffer.from(input);
      checkHash(bytes, hash);
      return archiveOperation(() => withDirectories(root, true, true, directory => publish(directory, name, bytes, hash)));
    },
    async read(key, size) {
      const { name, hash } = objectName(key);
      checkSize(size);
      return archiveOperation(() => withDirectories(root, true, false, directory => readObject(inside(directory, name), size, hash)));
    },
  };
}
