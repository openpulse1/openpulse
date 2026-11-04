import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  construct: vi.fn(), credential: vi.fn(), upload: vi.fn(), download: vi.fn(), list: vi.fn(),
  key: vi.fn(), sign: vi.fn(), container: vi.fn(), blob: vi.fn(),
}));
vi.mock('server-only', () => ({}));
vi.mock('@azure/identity', () => ({ DefaultAzureCredential: class { constructor() { h.credential(); } } }));
vi.mock('@azure/storage-blob', () => ({
  BlobServiceClient: class {
    accountName = 'stopenpulseschedprod';
    getUserDelegationKey = h.key;
    getContainerClient = h.container;
    constructor(...args: unknown[]) { h.construct(...args); }
  },
  BlobSASPermissions: { parse: (permissions: string) => ({ toString: () => permissions }) },
  SASProtocol: { Https: 'https' },
  generateBlobSASQueryParameters: h.sign,
}));

const origin = 'https://stopenpulseschedprod.blob.core.windows.net';
const insecureEndpoint = new URL(origin);
insecureEndpoint.protocol = 'http:';
const bytes = Buffer.from('complete bytes');

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  vi.stubEnv('AZURE_STORAGE_BLOB_ENDPOINT', origin);
  h.blob.mockImplementation((path: string) => ({ uploadData: h.upload, downloadToBuffer: h.download, url: `${origin}/briefs/${path}` }));
  h.container.mockReturnValue({ getBlockBlobClient: h.blob, listBlobsFlat: h.list });
  h.upload.mockResolvedValue({});
  h.download.mockResolvedValue(bytes);
  h.list.mockImplementation(async function* () { yield { name: 'client/brief.pdf', properties: { contentLength: bytes.length, createdOn: new Date('2026-10-29T00:00:00Z') } }; });
  h.key.mockImplementation(async (startsOn: Date, expiresOn: Date) => ({ signedStartsOn: startsOn, signedExpiresOn: expiresOn, value: 'fixture-key' }));
  h.sign.mockReturnValue({ toString: () => 'fixture-query' });
});
afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });

describe('Azure Blob storage boundary', () => {
  it('rejects other containers before constructing a credential', async () => {
    const api = await import('@/lib/storage/blob');
    await expect(api.uploadObject('canonical-originals', 'file.pdf', bytes, { contentType: 'application/pdf' })).rejects.toThrow('INVALID_STORAGE_CONTAINER');
    expect(h.construct).not.toHaveBeenCalled();
  });

  it.each(['', '../file', 'client/../file', '/file', 'client\\file', 'file..pdf'])('rejects unsafe object path %j', async path => {
    const api = await import('@/lib/storage/blob');
    await expect(api.downloadObject('briefs', path)).rejects.toThrow('INVALID_STORAGE_PATH');
    expect(h.construct).not.toHaveBeenCalled();
  });

  it.each([insecureEndpoint.toString(), 'https://example.test', 'https://storage.blob.core.windows.net.evil.test',
    'https://user:fixture@storage.blob.core.windows.net', 'https://storage.blob.core.windows.net/path',
    'https://storage.blob.core.windows.net/?query=fixture', 'https://storage.blob.core.windows.net/#fragment',
    'https://storage.blob.core.windows.net:8443', 'invalid'])('rejects invalid service endpoint %j', async value => {
    vi.stubEnv('AZURE_STORAGE_BLOB_ENDPOINT', value);
    const api = await import('@/lib/storage/blob');
    await expect(api.downloadObject('briefs', 'file')).rejects.toThrow('INVALID_BLOB_ENDPOINT');
    expect(h.construct).not.toHaveBeenCalled();
  });

  it('overwrites only when requested and caches the service client', async () => {
    const api = await import('@/lib/storage/blob');
    await api.uploadObject('briefs', 'client/brief.pdf', bytes, { contentType: 'application/pdf', overwrite: true });
    expect(h.upload).toHaveBeenCalledWith(bytes, { blobHTTPHeaders: { blobContentType: 'application/pdf' } });
    expect(await api.downloadObject('briefs', 'client/brief.pdf')).toEqual(bytes);
    expect(h.construct).toHaveBeenCalledTimes(1);
    expect(h.credential).toHaveBeenCalledTimes(1);
  });

  it('creates with an atomic no-overwrite condition and reports existing objects', async () => {
    const api = await import('@/lib/storage/blob');
    expect(await api.createObjectIfAbsent('official-source-archive', 'sha256/hash.pdf', bytes, 'application/pdf')).toBe('created');
    expect(h.upload).toHaveBeenCalledWith(bytes, { blobHTTPHeaders: { blobContentType: 'application/pdf' }, conditions: { ifNoneMatch: '*' } });
    h.upload.mockRejectedValueOnce({ statusCode: 412, code: 'ConditionNotMet' });
    expect(await api.createObjectIfAbsent('official-source-archive', 'sha256/hash.pdf', bytes, 'application/pdf')).toBe('exists');
    h.upload.mockRejectedValueOnce({ statusCode: 409, code: 'BlobAlreadyExists' });
    expect(await api.createObjectIfAbsent('official-source-archive', 'sha256/hash.pdf', bytes, 'application/pdf')).toBe('exists');
    h.upload.mockRejectedValueOnce({ statusCode: 409, code: 'ContainerBeingDeleted' });
    await expect(api.createObjectIfAbsent('official-source-archive', 'sha256/hash.pdf', bytes, 'application/pdf')).rejects.toMatchObject({ code: 'ContainerBeingDeleted' });
  });

  it('lists complete names, creation times and sizes, including an empty prefix', async () => {
    const api = await import('@/lib/storage/blob');
    expect(await api.listObjects('briefs', '')).toEqual([{ name: 'client/brief.pdf', createdAt: new Date('2026-10-29T00:00:00Z'), size: bytes.length }]);
    expect(h.list).toHaveBeenCalledWith({ prefix: '' });
    await expect(api.listObjects('briefs', '../')).rejects.toThrow('INVALID_STORAGE_PATH');
  });

  it('signs only one HTTPS read object and reuses the delegation key', async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date('2026-10-29T00:00:00Z'));
    const api = await import('@/lib/storage/blob');
    const urls = await Promise.all([api.signedReadUrl('briefs', 'client/one.pdf', 3600), api.signedReadUrl('briefs', 'client/two.pdf', 60)]);
    expect(urls[0]).toBe(`${origin}/briefs/client/one.pdf?fixture-query`);
    expect(h.key).toHaveBeenCalledTimes(1);
    const [options] = h.sign.mock.calls[0];
    expect(options).toMatchObject({ containerName: 'briefs', blobName: 'client/one.pdf', protocol: 'https', expiresOn: new Date('2026-10-29T01:00:00Z') });
    expect(options.permissions.toString()).toBe('r');
    const [starts, ends] = h.key.mock.calls[0];
    expect(ends.getTime() - starts.getTime()).toBe(7 * 86400_000);
  });

  it('renews a cached delegation key that cannot cover the requested URL lifetime', async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date('2026-10-29T00:00:00Z'));
    h.key.mockResolvedValueOnce({ signedExpiresOn: new Date('2026-10-29T01:00:00Z') });
    const api = await import('@/lib/storage/blob');
    await api.signedReadUrl('briefs', 'file', 60);
    vi.setSystemTime(new Date('2026-10-29T00:50:00Z'));
    await api.signedReadUrl('briefs', 'file', 3600);
    expect(h.key).toHaveBeenCalledTimes(2);
  });

  it.each([0, -1, 1.5, Number.NaN, 7 * 86400])('rejects unsafe signed URL lifetime %j', async seconds => {
    const api = await import('@/lib/storage/blob');
    await expect(api.signedReadUrl('briefs', 'file', seconds)).rejects.toThrow('INVALID_SIGNED_READ_EXPIRY');
    expect(h.key).not.toHaveBeenCalled();
  });
});
