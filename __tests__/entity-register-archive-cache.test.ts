import { readFileSync } from 'node:fs';
import { describe, it, expect, vi } from 'vitest';
import { createRegisterArchiveCache } from '../lib/entities/register-archive-cache';
import { parseParliamentMembers, validateCollection } from '../lib/entities/connectors/parliament';
const raw = readFileSync('__tests__/fixtures/entity-discovery/parliament-members-capture.html', 'utf8');
describe('public register reconstruction cache', () => {
    it('reuses identical bytes without caching canonical state', () => {
        const collection = parseParliamentMembers(raw, '2026-10-16T00:00:00Z'), verify = vi.fn(validateCollection), cache = createRegisterArchiveCache();
        const first = cache.validate(collection, verify, Date.parse('2026-10-16T01:00:00Z'));
        expect(cache.validate(structuredClone(collection), verify, Date.parse('2026-10-16T01:00:01Z'))).toBe(first);
        expect(verify).toHaveBeenCalledTimes(1);
        expect(Object.isFrozen(first.snapshot.records)).toBe(true);
    });
    it('does not reuse a same-version archive with altered source bytes', () => {
        const collection = parseParliamentMembers(raw, '2026-10-16T00:00:00Z'), cache = createRegisterArchiveCache();
        cache.validate(collection, validateCollection, Date.parse('2026-10-16T01:00:00Z'));
        const altered = structuredClone(collection);
        altered.raw += 'tampered';
        expect(() => cache.validate(altered, validateCollection, Date.parse('2026-10-16T01:00:01Z'))).toThrow();
    });
    it('revalidates after its short lifetime', () => {
        const collection = parseParliamentMembers(raw, '2026-10-16T00:00:00Z'), verify = vi.fn(validateCollection), cache = createRegisterArchiveCache();
        const start = Date.parse('2026-10-16T01:00:00Z');
        cache.validate(collection, verify, start);
        cache.validate(collection, verify, start + 300001);
        expect(verify).toHaveBeenCalledTimes(2);
    });
    it('advertises only live verified versions and never invents an archive from a version string',()=>{
        const collection=parseParliamentMembers(raw,'2026-10-16T00:00:00Z'),cache=createRegisterArchiveCache();
        const now=Date.parse('2026-10-16T01:00:00Z');
        expect(cache.get(collection.receipt.snapshotSha256,now)).toBeNull();expect(cache.versions(now)).toEqual([]);
        const verified=cache.validate(collection,validateCollection,now);
        expect(cache.versions(now)).toEqual([collection.receipt.snapshotSha256]);
        expect(cache.get(collection.receipt.snapshotSha256,now)).toBe(verified);
        expect(cache.versions(now+300001)).toEqual([]);expect(cache.get(collection.receipt.snapshotSha256,now+300001)).toBeNull();
    });
});
