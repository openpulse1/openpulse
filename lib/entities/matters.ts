// Same-matter rule for Phase 3.7 (design sections 6 and 9). False merges are worse than
// unresolved: two matters are the same only on a verified explicit cross-reference or a
// shared hard anchor (same issuing authority, jurisdiction, record type and reference).
// Shared people, departments or topics are at most a potential connection.

export interface MatterAnchor {
  issuingAuthority: string;
  jurisdiction: string;
  recordType: string;
  normalizedReference: string;
}

export interface MatterExplicitReference {
  matterId: string;
  sourceRecordId: string;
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

function anchorKey(anchor: MatterAnchor): string {
  return [
    key(anchor.issuingAuthority),
    key(anchor.jurisdiction),
    key(anchor.recordType),
    normalizeMatterReference(anchor.normalizedReference),
  ].join('\u0000');
}

function refersTo(from: MatterRecord, to: MatterRecord): boolean {
  return from.explicitReferences.some(
    (ref) => ref.matterId === to.id && ref.sourceRecordId.trim() !== '' && ref.passage.trim() !== '',
  );
}

function overlaps(a: string[], b: string[]): boolean {
  const left = new Set(a.map(key));
  return b.some((value) => left.has(key(value)));
}

export function classifyMatterPair(a: MatterRecord, b: MatterRecord): MatterPairResult {
  if (refersTo(a, b) || refersTo(b, a)) return { relation: 'same', basis: 'explicit_reference' };

  const anchorsA = new Set(a.anchors.filter((x) => x.normalizedReference.trim() !== '').map(anchorKey));
  if (b.anchors.some((x) => x.normalizedReference.trim() !== '' && anchorsA.has(anchorKey(x)))) {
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
