import { createHash } from 'node:crypto';
import type { Registry } from './discovery-v2/resolve';

export const groupLimit = 200;
export const historyLimit = 150;
export const fingerprint = (value: string) => createHash('sha256').update(value).digest('hex');
export const groupKey = (key: string, ids: readonly string[]) =>
  fingerprint(JSON.stringify([key, [...new Set(ids)].sort()]));

export const normalize = (s: string) => s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
  .replace(/[‐‑–—]/gu, '-').replace(/['‘’][^'‘’\s]+(?: [^'‘’\s]+)?['‘’]/gu, ' ').replace(/\s+/gu, ' ').trim();

// M3 intentionally omits candidate IDs for some refusals. Recover possible
// registered choices only for review. Never turn a refusal into a target.
export function choices(registry: Registry, key: string) {
  return registry.people.filter(p => {
    const canonical = normalize(p.name);
    return canonical === key || canonical.split(' ').at(-1) === key ||
      p.aliases?.some(a => normalize(a) === key);
  }).map(p => p.id);
}

export function candidates(registry: Registry, name: string, proposed: readonly string[] = []) {
  const active = new Set(registry.people.map(p => p.id));
  const pinned = proposed.filter(id => active.has(id));
  return [...new Set(pinned.length ? pinned : choices(registry, normalize(name)))].sort();
}
