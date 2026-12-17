import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { buildRegistry } from '../../../../lib/entities/discovery-v2/registry';
import { compactRecord, encodeCompactRecord, type EncodedRecord } from '../../../../lib/entities/discovery-v2/compact';
import { EXTRACTION_VERSION } from '../../../../lib/entities/discovery-v2/extract';
import { RESOLVER_VERSION, resolveRecord, type Registry } from '../../../../lib/entities/discovery-v2/resolve';

export const DISCOVERY_BATCH_SIZE = 16;
const TIER_VERSION = 'entity-extraction-v2.4';
const MAX_BATCHES = 4;
const MAX_RECORD_BYTES = 64 * 1024;
const MAX_COMPACT_BYTES = 96 * 1024;
const RUN_LIMIT_MS = 60_000;
const isoDay = z.iso.date();
const label = z.string().trim().min(1).max(256);
const key = z.string().regex(/^[a-f0-9]{64}$/u);
const undated = { effectiveDate: z.null(), departureDate: z.null() };
const registrySchema = z.strictObject({
  revision: key,
  policeReviewUntil: isoDay,
  input: z.strictObject({
    members: z.array(z.strictObject({ authorityKey: key, officialName: label, rosterName: label, party: label })).min(1).max(1_000),
    cabinet: z.array(z.strictObject({ name: label, office: z.enum(['president', 'deputy_president', 'minister', 'deputy_minister']),
      portfolio: label.nullable(), personKey: key.nullable() })).min(1).max(200),
    police: z.array(z.strictObject({ personName: label, office: label, status: z.enum(['acting', 'suspended', 'substantive']),
      personKey: key.nullable(), ...undated })).min(1).max(5),
    heads: z.array(z.strictObject({ body: label, bodyName: label, personName: label, headTitle: label,
      status: z.enum(['acting', 'substantive']), effectiveDate: isoDay.nullable(), departureDate: isoDay.nullable(),
      verifiedOn: isoDay.optional(), reviewUntil: isoDay.optional() })).max(50),
    cabinetCapturedOn: isoDay, policeVerifiedOn: isoDay, headsVerifiedOn: isoDay,
  }),
  canonicalIds: z.record(label, z.uuid()),
});

export function loadPublishedRegistry(value: unknown) {
  const published = registrySchema.safeParse(value);
  if (!published.success) throw new Error('DISCOVERY_REGISTRY_UNAVAILABLE');
  const { revision, input, canonicalIds, policeReviewUntil } = published.data;
  if (policeReviewUntil < input.policeVerifiedOn) throw new Error('DISCOVERY_REGISTRY_UNAVAILABLE');
  const members = new Set(input.members.map(member => member.authorityKey));
  if (members.size !== input.members.length
    || [...input.cabinet, ...input.police].some(entry => entry.personKey && !members.has(entry.personKey))) {
    throw new Error('DISCOVERY_REGISTRY_BINDINGS_INVALID');
  }
  const registry = buildRegistry(input);
  const people = new Map<string, Registry['people'][number]>();
  const bindings = new Map(Object.entries(canonicalIds));
  for (const person of registry.people) {
    const id = bindings.get(person.id);
    if (!id) throw new Error('DISCOVERY_REGISTRY_BINDINGS_INVALID');
    const officesForPerson = person.offices?.map(term => term.office === 'minister-of-police'
      ? { ...term, to: policeReviewUntil } : term);
    const existing = people.get(id);
    if (!existing) {
      people.set(id, { ...person, id, offices: officesForPerson });
      continue;
    }
    const offices = new Map([...(existing.offices ?? []), ...(officesForPerson ?? [])]
      .map(term => [JSON.stringify(term), term]));
    people.set(id, { ...existing, aliases: [...new Set(
      [...existing.aliases ?? [], person.name, ...person.aliases ?? []].filter(name => name !== existing.name))],
    context: [...new Set([...existing.context, ...person.context])], offices: [...offices.values()] });
  }
  if (bindings.size !== registry.people.length) throw new Error('DISCOVERY_REGISTRY_BINDINGS_INVALID');
  return { revision, registry: { people: [...people.values()], offices: registry.offices } };
}

const jobId = z.string().regex(/^[1-9]\d{0,18}$/u);
const leasedBatch = z.array(z.looseObject({ jobId })).max(DISCOVERY_BATCH_SIZE);
const workItem = z.strictObject({
  jobId,
  source: z.enum(['articles', 'official_document_versions']),
  recordId: z.string().min(1).max(160), sourceDate: isoDay.nullable(),
  text: z.string().nullable(), error: z.enum(['source_missing', 'source_too_large', 'source_invalid']).nullable(),
});
const tierItem = workItem.extend({ lengthTier: z.enum(['headline', 'medium', 'full']).nullable() });
type WorkItem = z.infer<typeof workItem> & { lengthTier?: z.infer<typeof tierItem>['lengthTier'] };
export type DiscoveryResult = { jobId: string; payload: EncodedRecord } |
  { jobId: string; error: NonNullable<WorkItem['error']> | 'processing_failed' | 'compact_too_large' };

export interface DiscoveryStore {
  readRegistry(signal: AbortSignal): Promise<unknown>;
  claim(token: string, limit: number, signal: AbortSignal): Promise<unknown>;
  finish(token: string, revision: string, results: DiscoveryResult[], signal: AbortSignal): Promise<unknown>;
}

const receipt = z.strictObject({ saved: z.number().int().nonnegative(), parked: z.number().int().nonnegative(), budgetReached: z.boolean() });

function processItem(item: WorkItem, registry: Registry): DiscoveryResult {
  const { jobId, text, error, source, recordId } = item;
  if (error) return { jobId, error };
  if (text === null) return { jobId, error: 'source_missing' };
  if (Buffer.byteLength(text) > MAX_RECORD_BYTES) return { jobId, error: 'source_too_large' };
  try {
    // Undated sources cannot regress into a currently verified office term.
    const date = item.sourceDate ?? '0001-01-01';
    const mentions = resolveRecord({ text, date }, registry);
    const weak = item.lengthTier === 'headline';
    const compact = compactRecord({ source, recordId, sourceDate: date, recordText: text,
      mentions: mentions.map(({ mention, resolution }) => ({
        mention, resolution: weak && resolution.level === 'resolved'
          ? { level: 'unresolved' as const, reasons: [...resolution.reasons, 'HEADLINE_WEAK_EVIDENCE'] }
          : resolution,
      })) });
    const payload = encodeCompactRecord(item.lengthTier
      ? { ...compact, lengthTier: item.lengthTier, extraction: TIER_VERSION + '+' + RESOLVER_VERSION }
      : compact);
    if (Buffer.byteLength(JSON.stringify(payload)) > MAX_COMPACT_BYTES) return { jobId, error: 'compact_too_large' };
    return { jobId, payload };
  } catch {
    return { jobId, error: 'processing_failed' };
  }
}

function prepareBatch(items: z.infer<typeof leasedBatch>, registry: Registry, timeLeft: () => number, tier: boolean) {
  const results: DiscoveryResult[] = [];
  for (const item of items) {
    if (timeLeft() <= 9_000) break;
    const parsed = (tier ? tierItem : workItem).safeParse(item);
    if (tier && parsed.success && ('lengthTier' in parsed.data)
        && (parsed.data.source === 'articles') !== (parsed.data.lengthTier !== null)) {
      throw new Error('DISCOVERY_INVALID_TIER');
    }
    results.push(parsed.success ? processItem(parsed.data, registry) : { jobId: item.jobId, error: 'source_invalid' });
  }
  return results;
}

function countReceipt(value: unknown, results: DiscoveryResult[]) {
  const finished = receipt.parse(value);
  if (finished.budgetReached && finished.saved === 0 && finished.parked === 0) return null;
  const saved = results.filter(result => 'payload' in result);
  if (finished.saved !== saved.length || finished.parked !== results.length - saved.length || finished.budgetReached) {
    throw new Error('DISCOVERY_RECEIPT_MISMATCH');
  }
  return { saved: finished.saved, parked: finished.parked,
    mentions: saved.reduce((total, result) => total + result.payload.entries.length, 0) };
}

type RunCounts = { batches: number; claimed: number; saved: number; parked: number; mentions: number };

async function runBatch(store: DiscoveryStore, published: ReturnType<typeof loadPublishedRegistry>,
  timeLeft: () => number, signal: AbortSignal, counts: RunCounts, tier: boolean) {
  if (timeLeft() <= 12_000) return 'deadline';
  const token = randomUUID();
  const items = leasedBatch.parse(await store.claim(token, DISCOVERY_BATCH_SIZE, signal));
  if (items.length === 0) return 'drained';
  counts.claimed += items.length;

  const results = prepareBatch(items, published.registry, timeLeft, tier);
  if (results.length === 0) return 'deadline';
  const finished = countReceipt(await store.finish(token, published.revision, results, signal), results);
  if (!finished) return 'storage_budget';

  counts.batches++;
  counts.saved += finished.saved;
  counts.parked += finished.parked;
  counts.mentions += finished.mentions;
  return results.length < items.length ? 'deadline' : 'progress';
}

const failureReasons: Readonly<Record<string, string>> = {
  DISCOVERY_REGISTRY_UNAVAILABLE: 'registry_unavailable',
  DISCOVERY_REGISTRY_BINDINGS_INVALID: 'registry_unavailable',
  DISCOVERY_RECEIPT_MISMATCH: 'receipt_mismatch',
};

// Telemetry only. The Data API authenticates the token. Never log claims or parse errors.
function daysUntilExpiry(token: string | undefined, now: number): number | null {
  if (!token || token.length > 8192) return null;
  const parts = token.split('.');
  if (parts.length !== 3 || !parts.every(part => /^[a-zA-Z0-9_-]+$/u.test(part))) return null;
  try {
    const { exp } = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    if (!Number.isSafeInteger(exp) || !Number.isSafeInteger(exp * 1000)) return null;
    return Math.max(0, Math.ceil((exp * 1000 - now) / 86_400_000));
  } catch {
    return null;
  }
}

export async function runEntityDiscovery(options: {
  enabled: boolean; lengthTierEnabled?: boolean; createStore: () => DiscoveryStore; now?: () => number; token?: string;
}) {
  const now = options.now ?? Date.now;
  const start = now();
  const tokenDaysLeft = daysUntilExpiry(options.token, start);
  const timeLeft = () => RUN_LIMIT_MS - (now() - start);
  const counts: RunCounts = { batches: 0, claimed: 0, saved: 0, parked: 0, mentions: 0 };
  const summary = (outcome: 'disabled' | 'healthy' | 'healthy_no_items' | 'warning' | 'failed', reason?: string) => ({
    event: 'scheduler_run', route: 'entityDiscoveryWorker', tokenDaysLeft, outcome, ...(reason ? { reason } : {}),
    durationMs: now() - start, extractionVersion: options.lengthTierEnabled ? TIER_VERSION : EXTRACTION_VERSION, resolverVersion: RESOLVER_VERSION, ...counts,
  });
  if (!options.enabled) return summary('disabled');
  const signal = AbortSignal.timeout(RUN_LIMIT_MS);
  try {
    const store = options.createStore();
    const published = loadPublishedRegistry(await store.readRegistry(signal));
    for (let batch = 0; batch < MAX_BATCHES; batch++) {
      const state = await runBatch(store, published, timeLeft, signal, counts, options.lengthTierEnabled === true);
      if (state === 'drained') break;
      if (state !== 'progress') return summary('warning', state);
    }
  } catch (error) {
    if (signal.aborted) return summary('failed', 'deadline');
    const cause = error instanceof Error ? error.message : '';
    return summary('failed', Object.hasOwn(failureReasons, cause) ? failureReasons[cause] : 'worker_unavailable');
  }
  if (counts.parked) return summary('warning', 'records_parked');
  return summary(counts.claimed ? 'healthy' : 'healthy_no_items');
}
