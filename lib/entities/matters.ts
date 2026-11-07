// Same-matter rule for Phase 3.7 (design sections 6 and 9). False merges are worse than
// unresolved: two matters are the same only on a verified explicit cross-reference or a
// shared hard anchor (same issuing authority, jurisdiction, record type and reference).
// An anchor missing any of those four parts never matches, and a cross-reference counts
// only with its source record (table, row id, text hash) and the located passage.
// Shared people, departments or topics are at most a potential connection.

export interface MatterAnchor {
  issuingAuthority: string;
  jurisdiction: string;
  recordType: string;
  normalizedReference: string;
}

export interface MatterExplicitReference {
  matterId: string;
  /** Held source table, e.g. `pmg_content`. */
  sourceIdentity: string;
  sourceRecordId: string;
  /** SHA-256 (hex) of the held source text the passage was read from. */
  sourceSha256: string;
  /** Character offsets of the passage in that text (counted as Array.from does). */
  spanStart: number;
  spanEnd: number;
  passage: string;
}

export interface MatterRecord {
  id: string;
  anchors: MatterAnchor[];
  explicitReferences: MatterExplicitReference[];
  participantIds: string[];
  departments: string[];
  topics: string[];
}

export type MatterRelation = 'same' | 'potential' | 'distinct';
export type MatterBasis = 'explicit_reference' | 'shared_hard_anchor' | 'subject_overlap' | 'none';

export interface MatterPairResult {
  relation: MatterRelation;
  basis: MatterBasis;
}

/** Uppercases, collapses whitespace and unifies `/`, `-` and `.` separators. Digits,
 * including leading zeros, are never altered, so different numbers never collide. */
export function normalizeMatterReference(raw: string): string {
  return raw
    .trim()
    .toUpperCase()
    .replace(/[\s/.\-]+/g, '-')
    .replace(/^-|-$/g, ''); // runs are already single '-' here
}

const key = (value: string) => value.trim().toLowerCase();

function completeAnchor(anchor: MatterAnchor): boolean {
  return [anchor.issuingAuthority, anchor.jurisdiction, anchor.recordType, anchor.normalizedReference]
    .every((part) => typeof part === 'string' && part.trim() !== '') && normalizeMatterReference(anchor.normalizedReference) !== '';
}

function anchorKey(anchor: MatterAnchor): string {
  return [
    key(anchor.issuingAuthority),
    key(anchor.jurisdiction),
    key(anchor.recordType),
    normalizeMatterReference(anchor.normalizedReference),
  ].join('\u0000');
}

const SHA256 = /^[0-9a-f]{64}$/;
const MAX_PASSAGE = 4000;

function hasProvenance(ref: MatterExplicitReference): boolean {
  const { sourceIdentity, sourceRecordId, sourceSha256, spanStart, spanEnd, passage } = ref;
  if (typeof sourceIdentity !== 'string' || sourceIdentity.trim() === '') return false;
  if (typeof sourceRecordId !== 'string' || sourceRecordId.trim() === '') return false;
  if (typeof sourceSha256 !== 'string' || !SHA256.test(sourceSha256)) return false;
  if (!Number.isInteger(spanStart) || !Number.isInteger(spanEnd)) return false;
  if (spanStart < 0 || spanEnd <= spanStart || spanEnd - spanStart > MAX_PASSAGE) return false;
  if (typeof passage !== 'string' || passage.trim() === '') return false;
  return Array.from(passage).length === spanEnd - spanStart;
}

function refersTo(from: MatterRecord, to: MatterRecord): boolean {
  return from.explicitReferences.some((ref) => ref.matterId === to.id && hasProvenance(ref));
}

function overlaps(a: string[], b: string[]): boolean {
  const left = new Set(a.map(key));
  return b.some((value) => left.has(key(value)));
}

export function classifyMatterPair(a: MatterRecord, b: MatterRecord): MatterPairResult {
  if (refersTo(a, b) || refersTo(b, a)) return { relation: 'same', basis: 'explicit_reference' };

  const anchorsA = new Set(a.anchors.filter(completeAnchor).map(anchorKey));
  if (b.anchors.some((x) => completeAnchor(x) && anchorsA.has(anchorKey(x)))) {
    return { relation: 'same', basis: 'shared_hard_anchor' };
  }

  if (
    overlaps(a.participantIds, b.participantIds) ||
    overlaps(a.departments, b.departments) ||
    overlaps(a.topics, b.topics)
  ) {
    return { relation: 'potential', basis: 'subject_overlap' };
  }

  return { relation: 'distinct', basis: 'none' };
}
