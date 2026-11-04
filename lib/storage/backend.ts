export type StorageBackend = 'supabase' | 'azure-blob';

export function getStorageBackend(): StorageBackend {
  const backend = process.env.OPENPULSE_STORAGE_BACKEND;
  if (backend === undefined || backend === 'supabase') return 'supabase';
  if (backend === 'azure-blob') return 'azure-blob';
  throw new Error('INVALID_STORAGE_BACKEND');
}
