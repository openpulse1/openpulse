/**
 * Compact mentions and the storage budget (design section 9).
 *
 * A compact record points into one source record and never copies its text. It carries the
 * record reference, source date, source hash and extraction version once, then one entry per
 * distinct surface: its kind, resolution level, the identity or candidate reference, reason codes
 * and every character span where it appears. Unresolved person mentions are kept so a name can be
 * rediscovered later. Ordinary capitalised words and photo credits are not stored: the corpus is
 * never deleted, so a later rescan can always recover them.
 */
import { createHash } from 'node:crypto';
import { EXTRACTION_VERSION, type ExtractedMention, type SurfaceKind } from './extract';
import { RESOLVER_VERSION, type Resolution } from './resolve';

export const COMPACT_SOURCES = ['articles', 'knowledge_chunks', 'pmg_content'] as const;
export type CompactSource = typeof COMPACT_SOURCES[number];

/** Kinds kept as observations. Everything else is counted, not stored. */
export const RETAINED_KINDS: ReadonlySet<SurfaceKind> = new Set(['person', 'organisation', 'protected_witness', 'event', 'place']);

export type CompactEntry = Readonly<{
  /** Normalised surface, at most 120 characters. */
  surface: string;
  kind: SurfaceKind;
  level: Resolution['level'];
  /** Person id when resolved; sorted candidate ids joined by "|" when ambiguous; otherwise null. */
  ref: string | null;
  reasons: readonly string[];
  /** [start, end) spans in the record, in order. */
  spans: readonly (readonly [number, number])[];
}>;

export type CompactRecord = Readonly<{
  source: CompactSource;
  recordId: string;
  sourceDate: string;
  sourceSha256: string;
  extraction: string;
  entries: readonly CompactEntry[];
  /** Mentions found but not retained, by kind. */
  dropped: Readonly<Partial<Record<SurfaceKind, number>>>;
}>;

const MAX_SURFACE = 120;

function refOf(resolution: Resolution) {
  if (resolution.level === 'resolved') return resolution.personId;
  if (resolution.level === 'ambiguous') return [...resolution.candidates].sort().join('|');
  return null;
}

export function compactRecord(input: {
  source: CompactSource; recordId: string; sourceDate: string; recordText: string;
  mentions: readonly { mention: ExtractedMention; resolution: Resolution }[];
}): CompactRecord {
  const groups = new Map<string, { entry: Omit<CompactEntry, 'spans'>; spans: [number, number][] }>();
  const dropped: Partial<Record<SurfaceKind, number>> = {};
  for (const { mention, resolution } of input.mentions) {
    if (mention.start < 0 || mention.end > input.recordText.length || mention.start >= mention.end) {
      throw new Error('COMPACT_MENTION_SPAN_INVALID');
    }
    if (input.recordText.slice(mention.start, mention.end) !== mention.surface) throw new Error('COMPACT_MENTION_SPAN_MISMATCH');
    if (!RETAINED_KINDS.has(mention.kind)) {
      dropped[mention.kind] = (dropped[mention.kind] ?? 0) + 1;
      continue;
    }
    const surface = mention.name.slice(0, MAX_SURFACE);
    const ref = refOf(resolution);
    const key = JSON.stringify([surface, mention.kind, resolution.level, ref]);
    const group = groups.get(key) ?? { entry: { surface, kind: mention.kind, level: resolution.level, ref, reasons: [...resolution.reasons] }, spans: [] };
    group.spans.push([mention.start, mention.end]);
    groups.set(key, group);
  }
  return {
    source: input.source,
    recordId: input.recordId,
    sourceDate: input.sourceDate,
    sourceSha256: createHash('sha256').update(input.recordText).digest('hex'),
    extraction: `${EXTRACTION_VERSION}+${RESOLVER_VERSION}`,
    entries: [...groups.values()].map(({ entry, spans }) => ({ ...entry, spans })),
    dropped,
  };
}

/** Approximate stored bytes: the JSON payload plus a fixed per-record overhead for Postgres. */
export const RECORD_OVERHEAD_BYTES = 64;
export function compactRecordBytes(record: CompactRecord) {
  return RECORD_OVERHEAD_BYTES + Buffer.byteLength(JSON.stringify(record));
}

export type StorageBudget = Readonly<{ dailyBytes: number; warnAt: number }>;

/**
 * Daily storage alarm. `warn` at the warning fraction, `stop` when the day's budget is spent;
 * a caller stops writing on `stop` and resumes the next day from its cursor.
 */
export function storageAlarm(bytesToday: number, budget: StorageBudget): 'ok' | 'warn' | 'stop' {
  if (Number.isNaN(budget.dailyBytes) || budget.dailyBytes <= 0
    || Number.isNaN(budget.warnAt) || budget.warnAt <= 0 || budget.warnAt >= 1) throw new Error('STORAGE_BUDGET_INVALID');
  if (bytesToday >= budget.dailyBytes) return 'stop';
  if (bytesToday >= budget.dailyBytes * budget.warnAt) return 'warn';
  return 'ok';
}
