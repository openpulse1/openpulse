import { sha256, stableJson } from './discovery';
import type { RegisterCollection } from './connectors/parliament';
/** Cache only immutable public source reconstruction, never canonical ownership or register heads. */
export function createRegisterArchiveCache(maxEntries = 4) {
    if (!Number.isInteger(maxEntries) || maxEntries < 1 || maxEntries > 8)
        throw new Error('INVALID_ARCHIVE_CACHE_LIMIT');
    const entries = new Map<string, {
        collection: RegisterCollection;
        until: number;
    }>();
    return {
        get(version: string, now = Date.now()): RegisterCollection | null {
            for (const [key, entry] of entries) {
                if (now >= entry.until || now < Date.parse(entry.collection.receipt.retrievedAt)) {
                    entries.delete(key);
                    continue;
                }
                if (entry.collection.receipt.snapshotSha256 === version) return entry.collection;
            }
            return null;
        },
        versions(now = Date.now()): string[] {
            return [...new Set([...entries.values()].filter(entry => now < entry.until
                && now >= Date.parse(entry.collection.receipt.retrievedAt)).map(entry => entry.collection.receipt.snapshotSha256))];
        },
        validate(input: RegisterCollection, verify: (value: RegisterCollection) => RegisterCollection, now = Date.now()): RegisterCollection {
            const serialized = stableJson(input);
            if (Buffer.byteLength(serialized) > 16000000)
                throw new Error('REGISTER_ARCHIVE_TOO_LARGE');
            const key = sha256(serialized), prior = entries.get(key);
            if (prior && now < prior.until && now >= Date.parse(prior.collection.receipt.retrievedAt))
                return prior.collection;
            entries.delete(key);
            const validated = verify(input);
            // The source verifier reconstructs this object; retain its issued proof identity and freeze it.
            const collection = validated;
            const freeze = (value: unknown): void => { if (value && typeof value === 'object') {
                Object.values(value).forEach(freeze);
                Object.freeze(value);
            } };
            freeze(collection);
            if (entries.size >= maxEntries)
                entries.delete(entries.keys().next().value!);
            entries.set(key, { collection, until: Math.min(now + 300000, Date.parse(collection.receipt.asOf) + 7 * 86400000) });
            return collection;
        },
    };
}
