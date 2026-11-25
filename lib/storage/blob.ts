import 'server-only';
import { DefaultAzureCredential } from '@azure/identity';
import {
  BlobServiceClient,
  BlobSASPermissions,
  SASProtocol,
  generateBlobSASQueryParameters,
  type UserDelegationKey,
} from '@azure/storage-blob';

const CONTAINERS = new Set(['briefs', 'official-source-archive', 'canonical-derivatives']);
const MINUTE = 60_000;
const KEY_LIFETIME = 7 * 24 * 60 * MINUTE;
const CLOCK_SKEW = 5 * MINUTE;
const MAX_READ_SECONDS = (KEY_LIFETIME - 2 * CLOCK_SKEW) / 1000;

interface BlobContext {
  endpoint: string;
  client: BlobServiceClient;
  delegationKey?: UserDelegationKey;
  keyRequest?: Promise<UserDelegationKey>;
}

export interface StoredObject {
  name: string;
  createdAt: Date | undefined;
  size: number;
}

let cached: BlobContext | undefined;

function validateTarget(container: string, path: string, allowEmpty = false): void {
  if (!CONTAINERS.has(container)) throw new Error('INVALID_STORAGE_CONTAINER');
  if ((!allowEmpty && !path) || path.startsWith('/') || path.includes('..') || path.includes('\\')) {
    throw new Error('INVALID_STORAGE_PATH');
  }
}

function endpoint(): string {
  try {
    const url = new URL(process.env.AZURE_STORAGE_BLOB_ENDPOINT ?? '');
    if (url.protocol !== 'https:' || !/^[a-z0-9]{3,24}\.blob\.core\.windows\.net$/.test(url.hostname)
      || url.username || url.password || url.port || url.pathname !== '/' || url.search || url.hash) {
      throw new Error('INVALID_BLOB_ENDPOINT');
    }
    return url.origin;
  } catch {
    throw new Error('INVALID_BLOB_ENDPOINT');
  }
}

function context(): BlobContext {
  const origin = endpoint();
  if (!cached || cached.endpoint !== origin) {
    cached = {
      endpoint: origin,
      client: new BlobServiceClient(origin, new DefaultAzureCredential(), {
        retryOptions: { maxTries: 2, tryTimeoutInMs: 20_000 },
      }),
    };
  }
  return cached;
}

export async function uploadObject(
  container: string,
  path: string,
  bytes: Buffer,
  options: { contentType: string; overwrite?: boolean },
): Promise<void> {
  validateTarget(container, path);
  await context().client.getContainerClient(container).getBlockBlobClient(path).uploadData(bytes, {
    blobHTTPHeaders: { blobContentType: options.contentType },
    ...(options.overwrite === false ? { conditions: { ifNoneMatch: '*' } } : {}),
  });
}

export async function createObjectIfAbsent(
  container: string, path: string, bytes: Buffer, contentType: string,
): Promise<'created' | 'exists'> {
  try {
    await uploadObject(container, path, bytes, { contentType, overwrite: false });
    return 'created';
  } catch (error) {
    if (error && typeof error === 'object' && 'statusCode' in error) {
      if (error.statusCode === 412 || (error.statusCode === 409 && 'code' in error && error.code === 'BlobAlreadyExists')) {
        return 'exists';
      }
    }
    throw error;
  }
}

export async function downloadObject(container: string, path: string): Promise<Buffer> {
  validateTarget(container, path);
  return context().client.getContainerClient(container).getBlockBlobClient(path).downloadToBuffer();
}

export async function listObjects(container: string, prefix: string): Promise<StoredObject[]> {
  validateTarget(container, prefix, true);
  const objects: StoredObject[] = [];
  for await (const item of context().client.getContainerClient(container).listBlobsFlat({ prefix })) {
    objects.push({
      name: item.name,
      createdAt: item.properties.createdOn ?? item.properties.lastModified,
      size: item.properties.contentLength ?? 0,
    });
  }
  return objects;
}

async function delegationKey(ctx: BlobContext, readExpiry: Date): Promise<UserDelegationKey> {
  const minimumExpiry = Math.max(Date.now() + CLOCK_SKEW, readExpiry.getTime() + MINUTE);
  if (ctx.delegationKey && ctx.delegationKey.signedExpiresOn.getTime() > minimumExpiry) return ctx.delegationKey;
  if (!ctx.keyRequest) {
    const startsOn = new Date(Date.now() - CLOCK_SKEW);
    ctx.keyRequest = ctx.client.getUserDelegationKey(startsOn, new Date(startsOn.getTime() + KEY_LIFETIME));
  }
  try {
    ctx.delegationKey = await ctx.keyRequest;
    if (ctx.delegationKey.signedExpiresOn.getTime() < readExpiry.getTime()) throw new Error('DELEGATION_KEY_EXPIRES_TOO_SOON');
    return ctx.delegationKey;
  } finally {
    ctx.keyRequest = undefined;
  }
}

export async function signedReadUrl(container: string, path: string, seconds: number): Promise<string> {
  validateTarget(container, path);
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > MAX_READ_SECONDS) throw new Error('INVALID_SIGNED_READ_EXPIRY');
  const ctx = context();
  const expiresOn = new Date(Date.now() + seconds * 1000);
  const key = await delegationKey(ctx, expiresOn);
  const query = generateBlobSASQueryParameters({
    containerName: container,
    blobName: path,
    permissions: BlobSASPermissions.parse('r'),
    protocol: SASProtocol.Https,
    expiresOn,
  }, key, ctx.client.accountName);
  return `${ctx.client.getContainerClient(container).getBlockBlobClient(path).url}?${query.toString()}`;
}
