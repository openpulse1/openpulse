import { createHash } from 'node:crypto';

// Same-matter rule for Phase 3.7 (design sections 6 and 9). False merges are worse than
// unresolved: two matters are the same only on a verified explicit cross-reference or a
// shared hard anchor (same issuing authority, jurisdiction, record type and reference).
// An anchor missing any of those four parts never matches. A cross-reference counts only
// when verifyMatterCrossReference has checked it against the retained source text: the
// text hash, the span and its hash, and an explicit same-matter assertion in the passage
// naming the other matter's reference. Shared people, departments or topics are at most a
// potential connection.

export interface MatterAnchor {
  issuingAuthority: string;
  jurisdiction: string;
  recordType: string;
  normalizedReference: string;
}

/** What a caller claims about a cross-reference, before verification. */
export interface MatterCrossReferenceClaim {
  /** The matter the passage says this one is the same as. */
  matterId: string;
  /** That matter's reference as the passage should name it, e.g. `RFQ 12/2025`. */
  targetReference: string;
  /** The citing matter's own reference; needed only for the "<reference> refers to <reference>" form. */
  sourceReference?: string;
  /** Held source table, e.g. `pmg_content`. */
  sourceIdentity: string;
  sourceRecordId: string;
  /** SHA-256 (hex) of the whole retained source text. */
  sourceSha256: string;
  /** Character offsets of the passage in that text (counted as Array.from does). */
  spanStart: number;
  spanEnd: number;
  passage: string;
  /** SHA-256 (hex) of the passage text. */
  spanSha256: string;
}

declare const verifiedCrossReference: unique symbol;

/** A cross-reference that verifyMatterCrossReference accepted. Only that function creates
 * one; the classifier ignores any other object, including copies and casts. */
export type VerifiedMatterCrossReference = Readonly<MatterCrossReferenceClaim> & {
  readonly [verifiedCrossReference]: true;
};

export type MatterCrossReferenceVerification =
  | { status: 'verified'; reference: VerifiedMatterCrossReference }
  /** The passage is genuine but does not plainly assert the same matter: leave unresolved. */
  | { status: 'deferred'; reason: 'NEGATED' | 'HEDGED' | 'NO_ASSERTION' }
  | { status: 'rejected'; reason: 'PROVENANCE_INVALID' | 'SOURCE_HASH_MISMATCH' | 'SPAN_INVALID' | 'PASSAGE_MISMATCH' | 'SPAN_HASH_MISMATCH' };

export interface MatterRecord {
  id: string;
  anchors: MatterAnchor[];
  explicitReferences: readonly VerifiedMatterCrossReference[];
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
// A parliamentary question reference carries its year: "Question 101/2026", "Question 101 of 2026",
// "Q101/2026" and "Question No. 101 (2026)" are one question, keyed QUESTION-101-2026. Digits are
// never altered. Kept identical to public.normalize_matter_reference (20261107170000).
const QUESTION_HEAD = /^(?:question|q)[\s.]*(?:no[\s.]*)?/iu;
const QUESTION_TAIL = /^(\d{1,6})\s*(?:[/(,-]|of)\s*((?:19|20)\d{2})\)?$/iu;

function questionKey(raw: string): string | null {
  const text = raw.trim();
  const head = QUESTION_HEAD.exec(text);
  if (!head) return null;
  const tail = QUESTION_TAIL.exec(text.slice(head[0].length));
  return tail ? `QUESTION-${tail[1]}-${tail[2]}` : null;
}

export function normalizeMatterReference(raw: string): string {
  const question = questionKey(raw);
  if (question) return question;
  return raw
    .trim()
    .toUpperCase()
    .replace(/[\s/.\-]+/g, '-')
    .replace(/^-|-$/g, ''); // runs are already single '-' here
}

/** Record types for parliamentary questions; the year belongs in the reference, never here. */
export function isQuestionRecordType(recordType: string): boolean {
  return /\bquestions?\b/iu.test(recordType);
}

/**
 * Why a question anchor cannot be stored, or null. Mirrors the guard on entity_matter_anchors
 * (20261107170000): a question record type may not contain a year, and its reference must
 * normalise to QUESTION-<number>-<year>.
 */
export function questionAnchorProblem(recordType: string, reference: string):
  'MATTER_RECORD_TYPE_HAS_YEAR' | 'MATTER_QUESTION_YEAR_REQUIRED' | null {
  if (!isQuestionRecordType(recordType)) return null;
  if (/\b(?:19|20)\d{2}\b/u.test(recordType)) return 'MATTER_RECORD_TYPE_HAS_YEAR';
  return /^QUESTION-\d{1,6}-(?:19|20)\d{2}$/u.test(normalizeMatterReference(reference)) ? null : 'MATTER_QUESTION_YEAR_REQUIRED';
}

const key = (value: string) => value.trim().toLowerCase();

function completeAnchor(anchor: MatterAnchor): boolean {
  return [anchor.issuingAuthority, anchor.jurisdiction, anchor.recordType, anchor.normalizedReference]
    .every((part) => typeof part === 'string' && part.trim() !== '') && normalizeMatterReference(anchor.normalizedReference) !== ''
    && questionAnchorProblem(anchor.recordType, anchor.normalizedReference) === null;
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
const verified = new WeakSet<object>();
const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Matches a reference however it is spaced or separated, never inside a longer token, so
 * `RFQ 12/2025` matches `rfq-12-2025` but never `RFQ 112/2025` or `RFQ 12/20251`. */
function referencePattern(reference: string): string | null {
  const normalized = normalizeMatterReference(reference);
  if (normalized === '') return null;
  return `(?<![\\p{L}\\p{N}])${normalized.split('-').map(escape).join('[\\s/.\\-]+')}(?![\\p{L}\\p{N}])`;
}

// Any of these anywhere in the passage defers: a contrast, denial or doubt is never read
// as the same matter. Deliberately broad; a deferred reference stays unresolved.
const NEGATION = /\b(?:not|never|neither|nor|cannot|different|differs|differing|unrelated|distinct|separate|unlike|contrary|rather than|other than|instead)\b|n['’]t\b/iu;
const HEDGE = /\?|\b(?:may|might|could|possibly|perhaps|probably|allegedly|reportedly|apparently|seemingly|whether|if|unclear|unconfirmed|suspected|believed)\b/iu;
// Cues that, followed directly by the other matter's reference, assert one matter.
const SAME_MATTER_CUES = ['also known as', 'the same matter as', 'same matter as', 'previously referred to as',
  'formerly referred to as', 'previously known as', 'formerly known as'];
const LINK = `[\\s"'“”‘’(:]*`;

function assertsSameMatter(passage: string, targetReference: string, sourceReference: string | undefined): boolean {
  const target = referencePattern(targetReference);
  if (!target) return false;
  const cues = SAME_MATTER_CUES.map((cue) => cue.split(' ').map(escape).join('\\s+')).join('|');
  if (new RegExp(`\\b(?:${cues})${LINK}${target}`, 'iu').test(passage)) return true;
  // "<this matter's reference> refers to <the other matter's reference>"
  const source = sourceReference === undefined ? null : referencePattern(sourceReference);
  return source !== null && normalizeMatterReference(sourceReference ?? '') !== normalizeMatterReference(targetReference)
    && new RegExp(`${source}${LINK}refers\\s+to${LINK}${target}`, 'iu').test(passage);
}

/** Checks a claimed cross-reference against the retained source text it was read from. */
export function verifyMatterCrossReference(claim: MatterCrossReferenceClaim, sourceText: string): MatterCrossReferenceVerification {
  const { matterId, targetReference, sourceIdentity, sourceRecordId, sourceSha256, spanStart, spanEnd, passage, spanSha256 } = claim;
  const text = (value: unknown) => typeof value === 'string' && value.trim() !== '';
  if (!text(matterId) || !text(targetReference) || !text(sourceIdentity) || !text(sourceRecordId)
    || typeof sourceSha256 !== 'string' || !SHA256.test(sourceSha256)
    || typeof spanSha256 !== 'string' || !SHA256.test(spanSha256)
    || typeof passage !== 'string' || typeof sourceText !== 'string'
    || (claim.sourceReference !== undefined && !text(claim.sourceReference))) {
    return { status: 'rejected', reason: 'PROVENANCE_INVALID' };
  }
  if (sha256(sourceText) !== sourceSha256) return { status: 'rejected', reason: 'SOURCE_HASH_MISMATCH' };
  const chars = Array.from(sourceText);
  if (!Number.isInteger(spanStart) || !Number.isInteger(spanEnd) || spanStart < 0 || spanEnd <= spanStart
    || spanEnd > chars.length || spanEnd - spanStart > MAX_PASSAGE) {
    return { status: 'rejected', reason: 'SPAN_INVALID' };
  }
  if (chars.slice(spanStart, spanEnd).join('') !== passage) return { status: 'rejected', reason: 'PASSAGE_MISMATCH' };
  if (sha256(passage) !== spanSha256) return { status: 'rejected', reason: 'SPAN_HASH_MISMATCH' };
  if (NEGATION.test(passage)) return { status: 'deferred', reason: 'NEGATED' };
  if (HEDGE.test(passage)) return { status: 'deferred', reason: 'HEDGED' };
  if (!assertsSameMatter(passage, targetReference, claim.sourceReference)) return { status: 'deferred', reason: 'NO_ASSERTION' };
  const reference = Object.freeze({ ...claim }) as VerifiedMatterCrossReference;
  verified.add(reference);
  return { status: 'verified', reference };
}

function refersTo(from: MatterRecord, to: MatterRecord): boolean {
  const targets = new Set(to.anchors.filter(completeAnchor).map((x) => normalizeMatterReference(x.normalizedReference)));
  return from.explicitReferences.some((ref) => verified.has(ref) && ref.matterId === to.id
    && targets.has(normalizeMatterReference(ref.targetReference)));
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
