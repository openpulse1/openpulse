import { z } from 'zod';
import { normalizeEntityName } from '@/lib/ai/entity-name-matcher';
import { DISCOVERY_VERSION, sha256, stableJson } from './discovery';

const sha = z.string().regex(/^[a-f0-9]{64}$/);
export const observationInputSchema = z.object({
  sourceIdentity: z.string().min(1).max(256),
  sourceRecordId: z.string().min(1).max(256),
  sourceUrl: z.string().url().nullable(),
  sourceClass: z.enum(['document', 'news', 'parliament', 'party_statement', 'social', 'video', 'official_register']),
  sourceSha256: sha,
  contentSha256: sha,
  text: z.string().min(1).max(1_000_000),
  name: z.string().trim().min(1).max(256),
  start: z.number().int().nonnegative(),
  end: z.number().int().positive(),
  pageStart: z.number().int().positive().nullable(),
  pageEnd: z.number().int().positive().nullable(),
  publishedAt: z.string().datetime({ offset: true }).nullable(),
  extractionVersion: z.string().min(1).max(128),
}).strict();

export type ObservationInput = z.infer<typeof observationInputSchema>;
export const OBSERVATION_VERSION='entity-discovery-v2';
export type ObservationVersion=typeof DISCOVERY_VERSION|typeof OBSERVATION_VERSION;
export type DiscoveryObservation = ObservationInput & {
  id: string;
  normalizedName: string;
  state: 'unresolved';
  clientVisible: false;
  version: ObservationVersion;
};

/** Offsets count Unicode code points, matching PostgreSQL and the document importer. */
export function createObservation(input: unknown,version:ObservationVersion=OBSERVATION_VERSION): DiscoveryObservation {
  const row = observationInputSchema.parse(input);
  if(version!==DISCOVERY_VERSION&&version!==OBSERVATION_VERSION)throw new Error('INVALID_OBSERVATION_VERSION');
  if(version===OBSERVATION_VERSION&&row.publishedAt!==null)row.publishedAt=new Date(row.publishedAt).toISOString();
  const characters = Array.from(row.text);
  if (sha256(row.text) !== row.contentSha256 || row.end <= row.start || row.end > characters.length ||
      characters.slice(row.start, row.end).join('') !== row.name) throw new Error('OBSERVATION_EVIDENCE_MISMATCH');
  if ((row.pageStart === null) !== (row.pageEnd === null) ||
      (row.pageStart !== null && row.pageEnd !== null && row.pageEnd < row.pageStart)) throw new Error('INVALID_PAGE_RANGE');
  if (row.sourceUrl) {
    const url = new URL(row.sourceUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('INVALID_SOURCE_URL');
  }
  const normalizedName = normalizeEntityName(row.name);
  if (!normalizedName) throw new Error('EMPTY_IDENTITY_FORM');
  // Identical strings in different passages remain observations, not merged people.
  const id = version===DISCOVERY_VERSION?sha256(stableJson([DISCOVERY_VERSION, row.sourceIdentity, row.sourceRecordId, row.sourceSha256, row.contentSha256,
    row.start, row.end, row.extractionVersion])):sha256(stableJson([OBSERVATION_VERSION,row]));
  return { ...row, id, normalizedName, state: 'unresolved', clientVisible: false, version };
}

export interface DiscoveryStagingClient {
  rpc(name: 'stage_entity_discovery_observations', args: { p_rows: DiscoveryObservation[] }): PromiseLike<{
    data: unknown;
    error: { message: string } | null;
  }>;
}

const receiptSchema = z.object({ inserted: z.number().int().nonnegative(), unchanged: z.number().int().nonnegative() }).strict();

/** Each bounded batch commits atomically; safe to repeat after a lost response. */
export async function stageObservations(db: DiscoveryStagingClient, inputs: readonly unknown[]) {
  if (inputs.length > 500) throw new Error('OBSERVATION_BATCH_TOO_LARGE');
  const rows = inputs.map(input => createObservation(input));
  if (!rows.length) return { inserted: 0, unchanged: 0 };
  const { data, error } = await db.rpc('stage_entity_discovery_observations', { p_rows: rows });
  if (error) throw new Error('DISCOVERY_STAGING_FAILED', { cause: error });
  const receipt = receiptSchema.parse(data);
  if (receipt.inserted + receipt.unchanged !== rows.length) throw new Error('DISCOVERY_STAGING_COUNT_MISMATCH');
  return receipt;
}
