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

export const COMPACT_SOURCES = ['articles', 'knowledge_chunks', 'pmg_content', 'official_document_versions'] as const;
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

export type ArticleLengthTier = 'headline' | 'medium' | 'full';

export type CompactRecord = Readonly<{
  source: CompactSource;
  recordId: string;
  sourceDate: string;
  sourceSha256: string;
  lengthTier?: ArticleLengthTier;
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

/**
 * Storage encoding. Field names are not repeated per entry: each entry is a positional tuple
 * with numeric codes, and spans are one flat list. The code tables are append-only: a code is
 * never reused or reordered, so stored rows stay readable by later versions. Unknown values fail
 * closed on both encode and decode.
 */
export const ENCODING_VERSION = 1;
export const KIND_CODES: readonly SurfaceKind[] = ['person', 'organisation', 'place', 'event', 'protected_witness',
  'photo_credit', 'common_word'];
export const LEVEL_CODES: readonly Resolution['level'][] = ['resolved', 'ambiguous', 'unresolved', 'new_candidate',
  'never_resolved', 'not_a_person'];
export const REASON_CODES: readonly string[] = ['NAME_OR_ALIAS_EXACT', 'NAME_SHARED', 'FULL_NAME_NOT_KNOWN',
  'SURNAME_ONLY', 'SAME_RECORD_FULL_NAME', 'SAME_RECORD_UNKNOWN_FULL_NAME', 'SAME_RECORD_SEVERAL_FULL_NAMES',
  'SINGLE_TOKEN_NOT_A_KNOWN_SURNAME', 'CONTEXT_DISTINGUISHES', 'CONTEXT_CONFIRMS', 'CONTEXT_TIED',
  'NO_DISTINGUISHING_CONTEXT', 'OFFICE_HOLDER_ON_DATE', 'OFFICE_SHARED_ON_DATE', 'NO_OFFICE_HOLDER_ON_DATE',
  'PROTECTED_WITNESS_LABEL', 'PERSON', 'ORGANISATION', 'PLACE', 'EVENT', 'PROTECTED_WITNESS', 'PHOTO_CREDIT',
  'COMMON_WORD', 'SUBSTANTIVE', 'ACTING', 'SUSPENDED', 'OFFICE_TITLES_NAMED_PERSON', 'NAMED_PERSON_OFFICE_CONFLICT',
  'HEADLINE_WEAK_EVIDENCE'];

/** [surface, kind, level, ref, reasons, flatSpans] */
export type EncodedEntry = [string, number, number, string | null, number[], number[]];
export type EncodedRecord = Readonly<{
  lengthTier?: ArticleLengthTier;
  v: number; source: CompactSource; recordId: string; sourceDate: string; sourceSha256: string; extraction: string;
  entries: EncodedEntry[]; dropped: Readonly<Partial<Record<SurfaceKind, number>>>;
}>;

function codeOf<T>(table: readonly T[], value: T, error: string) {
  const code = table.indexOf(value);
  if (code < 0) throw new Error(error);
  return code;
}
function valueOf<T>(table: readonly T[], code: number, error: string) {
  if (!Number.isInteger(code) || code < 0 || code >= table.length) throw new Error(error);
  return table[code];
}

export function encodeCompactRecord(record: CompactRecord): EncodedRecord {
  return {
    v: ENCODING_VERSION, source: record.source, recordId: record.recordId, sourceDate: record.sourceDate,
    ...(record.lengthTier ? { lengthTier: record.lengthTier } : {}),
    sourceSha256: record.sourceSha256, extraction: record.extraction, dropped: record.dropped,
    entries: record.entries.map(entry => [
      entry.surface,
      codeOf(KIND_CODES, entry.kind, 'COMPACT_UNKNOWN_KIND'),
      codeOf(LEVEL_CODES, entry.level, 'COMPACT_UNKNOWN_LEVEL'),
      entry.ref,
      entry.reasons.map(reason => codeOf(REASON_CODES, reason, 'COMPACT_UNKNOWN_REASON')),
      entry.spans.flat(),
    ]),
  };
}

export function decodeCompactRecord(encoded: EncodedRecord): CompactRecord {
  if (encoded.v !== ENCODING_VERSION) throw new Error('COMPACT_UNKNOWN_ENCODING');
  return {
    source: encoded.source, recordId: encoded.recordId, sourceDate: encoded.sourceDate,
    ...(encoded.lengthTier ? { lengthTier: encoded.lengthTier } : {}),
    sourceSha256: encoded.sourceSha256, extraction: encoded.extraction, dropped: encoded.dropped,
    entries: encoded.entries.map(([surface, kind, level, ref, reasons, flat]) => {
      if (flat.length % 2) throw new Error('COMPACT_SPANS_INVALID');
      const spans: [number, number][] = [];
      for (let i = 0; i < flat.length; i += 2) spans.push([flat[i], flat[i + 1]]);
      return {
        surface, ref, spans,
        kind: valueOf(KIND_CODES, kind, 'COMPACT_UNKNOWN_KIND'),
        level: valueOf(LEVEL_CODES, level, 'COMPACT_UNKNOWN_LEVEL'),
        reasons: reasons.map(code => valueOf(REASON_CODES, code, 'COMPACT_UNKNOWN_REASON')),
      };
    }),
  };
}

/** Stored bytes of the encoded form plus a fixed per-record overhead. */
export function encodedRecordBytes(record: CompactRecord) {
  return RECORD_OVERHEAD_BYTES + Buffer.byteLength(JSON.stringify(encodeCompactRecord(record)));
}
