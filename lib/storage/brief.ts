import { getStorageBackend } from './backend';

const BRIEF_LOCAL_STORAGE_DISABLED = 'BRIEF_LOCAL_STORAGE_DISABLED';

export function localBriefStorageError() {
  return process.env.OPENPULSE_STORAGE_BACKEND === 'local-disk' ? BRIEF_LOCAL_STORAGE_DISABLED : null;
}

export function getBriefStorageBackend() {
  const backend = getStorageBackend();
  if (backend === 'local-disk') throw new Error(BRIEF_LOCAL_STORAGE_DISABLED);
  return backend;
}
