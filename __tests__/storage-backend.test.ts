import { afterEach, describe, expect, it, vi } from 'vitest';
import { getStorageBackend } from '@/lib/storage/backend';

afterEach(() => vi.unstubAllEnvs());

describe('application storage backend selection', () => {
  it('keeps Supabase as the unset and explicit default', () => {
    vi.stubEnv('OPENPULSE_STORAGE_BACKEND', undefined);
    expect(getStorageBackend()).toBe('supabase');
    vi.stubEnv('OPENPULSE_STORAGE_BACKEND', 'supabase');
    expect(getStorageBackend()).toBe('supabase');
  });

  it('selects Azure Blob explicitly', () => {
    vi.stubEnv('OPENPULSE_STORAGE_BACKEND', 'azure-blob');
    expect(getStorageBackend()).toBe('azure-blob');
  });

  it.each(['', 'azure', 'SUPABASE', ' azure-blob'])('rejects an unknown selector %j', value => {
    vi.stubEnv('OPENPULSE_STORAGE_BACKEND', value);
    expect(getStorageBackend).toThrow('INVALID_STORAGE_BACKEND');
  });
});
