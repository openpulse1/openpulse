import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  classifyMatterPair, normalizeMatterReference, questionAnchorProblem, verifyMatterCrossReference,
  type MatterCrossReferenceClaim, type MatterRecord, type VerifiedMatterCrossReference,
} from '@/lib/entities/matters';

const anchor = (issuingAuthority: string, normalizedReference: string, recordType = 'tender', jurisdiction = 'national') =>
  ({ issuingAuthority, jurisdiction, recordType, normalizedReference });
const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

// Synthetic retained source text; claims locate a passage in it by character offsets.
const SOURCE = 'Hansard, 4 March. Ms Adèle Witness 👍 said tender RFQ 19/2025, also known as RFQ 12/2025, was cancelled.';
const claimFor = (text: string, passage: string, over: Partial<MatterCrossReferenceClaim> = {}): MatterCrossReferenceClaim => {
  const at = Array.from(text.slice(0, text.indexOf(passage))).length;
  if (text.indexOf(passage) < 0) throw new Error('passage not in text');
  return { matterId: 'm-a', targetReference: 'RFQ 12/2025', sourceIdentity: 'pmg_content', sourceRecordId: 'pmg-311',
    sourceSha256: sha256(text), spanStart: at, spanEnd: at + Array.from(passage).length, passage,
    spanSha256: sha256(passage), ...over };
};
const verify = (text: string, passage: string, over: Partial<MatterCrossReferenceClaim> = {}) =>
  verifyMatterCrossReference(claimFor(text, passage, over), text);
const verified = (text: string, passage: string, over: Partial<MatterCrossReferenceClaim> = {}): VerifiedMatterCrossReference => {
  const result = verify(text, passage, over);
  if (result.status !== 'verified') throw new Error(`not verified: ${JSON.stringify(result)}`);
  return result.reference;
};

const matter = (id: string, over: Partial<MatterRecord> = {}): MatterRecord =>
  ({ id, anchors: [], explicitReferences: [], participantIds: [], departments: [], topics: [], ...over });

describe('normalizeMatterReference', () => {
  it('treats spacing, case and separator variants of one reference as equal', () => {
    expect(normalizeMatterReference('rfq 12 / 2025')).toBe(normalizeMatterReference('RFQ-12-2025'));
    expect(normalizeMatterReference('RFQ.12.2025')).toBe(normalizeMatterReference('RFQ 12/2025'));
  });

  it('never merges references whose digits differ', () => {
    expect(normalizeMatterReference('RFQ 12/2025')).not.toBe(normalizeMatterReference('RFQ 13/2025'));
    expect(normalizeMatterReference('RFQ 012/2025')).not.toBe(normalizeMatterReference('RFQ 12/2025'));
  });
});

describe('classifyMatterPair', () => {
  it('(a) keeps two investigations with the same people, department and subject but different references apart', () => {
    const shared = { participantIds: ['p-1', 'p-2'], departments: ['saps'], topics: ['procurement'] };
    const a = matter('m-a', { ...shared, anchors: [anchor('saps', 'RFQ-12-2025')] });
    const b = matter('m-b', { ...shared, anchors: [anchor('saps', 'RFQ-19-2025')] });
    expect(classifyMatterPair(a, b)).toEqual({ relation: 'potential', basis: 'subject_overlap' });
  });

  it('(a) reports distinct when nothing overlaps', () => {
    const a = matter('m-a', { anchors: [anchor('saps', 'RFQ-12-2025')], topics: ['procurement'] });
    const b = matter('m-b', { anchors: [anchor('dpw', 'RFQ-19-2025')], topics: ['housing'] });
    expect(classifyMatterPair(a, b)).toEqual({ relation: 'distinct', basis: 'none' });
  });

  it('(b) does not treat an identical reference from a different issuing authority as the same matter', () => {
    const a = matter('m-a', { anchors: [anchor('saps', 'RFQ-12-2025')] });
    const b = matter('m-b', { anchors: [anchor('dpw', 'RFQ-12-2025')] });
    expect(classifyMatterPair(a, b)).toEqual({ relation: 'distinct', basis: 'none' });
  });

  it('(b) does not match an identical reference of a different record type or jurisdiction', () => {
    const a = matter('m-a', { anchors: [anchor('saps', 'CASE-44-2025', 'case')] });
    const b = matter('m-b', { anchors: [anchor('saps', 'CASE-44-2025', 'tender')] });
    const c = matter('m-c', { anchors: [anchor('saps', 'CASE-44-2025', 'case', 'gauteng')] });
    expect(classifyMatterPair(a, b).relation).toBe('distinct');
    expect(classifyMatterPair(a, c).relation).toBe('distinct');
  });

  it('matches a shared hard anchor from the same authority, jurisdiction and record type', () => {
    const a = matter('m-a', { anchors: [anchor('saps', 'RFQ-12-2025')] });
    const b = matter('m-b', { anchors: [anchor('saps', 'RFQ-12-2025')] });
    expect(classifyMatterPair(a, b)).toEqual({ relation: 'same', basis: 'shared_hard_anchor' });
  });

  it('(c) links matters when a verified source passage says one is also known as the other', () => {
    const a = matter('m-a', { anchors: [anchor('dpw', 'RFQ-12-2025')] });
    const b = matter('m-b', {
      anchors: [anchor('dpw', 'RFQ-19-2025')],
      explicitReferences: [verified(SOURCE, 'tender RFQ 19/2025, also known as RFQ 12/2025, was cancelled')],
    });
    expect(classifyMatterPair(a, b)).toEqual({ relation: 'same', basis: 'explicit_reference' });
    expect(classifyMatterPair(b, a)).toEqual({ relation: 'same', basis: 'explicit_reference' });
  });

  it('lets a verified cross-reference connect matters whose anchors come from different authorities', () => {
    const text = 'The SAPS case CAS 44/2025 is the same matter as RFQ 12/2025 at the department.';
    const a = matter('m-a', { anchors: [anchor('dpw', 'RFQ-12-2025')] });
    const b = matter('m-b', { anchors: [anchor('saps', 'CAS-44-2025', 'case')],
      explicitReferences: [verified(text, 'CAS 44/2025 is the same matter as RFQ 12/2025')] });
    expect(classifyMatterPair(a, b).basis).toBe('explicit_reference');
  });

  it('never treats shared dates or participants alone as the same matter', () => {
    const a = matter('m-a', { participantIds: ['p-1'] });
    const b = matter('m-b', { participantIds: ['p-1'] });
    expect(classifyMatterPair(a, b)).toEqual({ relation: 'potential', basis: 'subject_overlap' });
  });

  it('accepts each conservative same-matter form, naming the other matter\'s reference', () => {
    const passages: Array<[string, Partial<MatterCrossReferenceClaim>]> = [
      ['The inquiry, previously referred to as RFQ 12/2025, resumes.', {}],
      ['Matter RFQ 19/2025 (formerly known as "RFQ-12-2025") resumes.', {}],
      ['RFQ 19/2025 refers to RFQ 12/2025 in the minutes.', { sourceReference: 'RFQ 19/2025' }],
    ];
    for (const [text, over] of passages) expect(verify(text, text, over).status, text).toBe('verified');
  });

  it('defers a genuine passage that contrasts, denies or doubts the link (the review case)', () => {
    const cases: Array<[string, string]> = [
      ['These are different cases', 'NEGATED'],
      ['RFQ 19/2025 is not the same matter as RFQ 12/2025.', 'NEGATED'],
      ['RFQ 19/2025 is unrelated to RFQ 12/2025, also known as RFQ 12/2025.', 'NEGATED'],
      ["RFQ 19/2025 isn't also known as RFQ 12/2025.", 'NEGATED'],
      ['RFQ 19/2025 is separate from tender RFQ 12/2025.', 'NEGATED'],
      ['RFQ 19/2025 may be the same matter as RFQ 12/2025.', 'HEDGED'],
      ['Is RFQ 19/2025 also known as RFQ 12/2025?', 'HEDGED'],
      ['RFQ 19/2025 is reportedly also known as RFQ 12/2025.', 'HEDGED'],
      ['The department awarded tender RFQ 12/2025 last year.', 'NO_ASSERTION'],
      ['RFQ 19/2025 also known as RFQ 13/2025.', 'NO_ASSERTION'],
      ['RFQ 19/2025 is the same matter as tender RFQ 12/2025.', 'NO_ASSERTION'], // the reference must follow the cue
      ['RFQ 19/2025 also known as RFQ 112/2025.', 'NO_ASSERTION'],
      ['RFQ 19/2025 also known as RFQ 12/20251.', 'NO_ASSERTION'],
      ['RFQ 12/2025 refers to RFQ 12/2025.', 'NO_ASSERTION'],
      ['RFQ 19/2025 refers to RFQ 12/2025.', 'NO_ASSERTION'], // no sourceReference given
    ];
    for (const [text, reason] of cases) {
      const over = text.includes('refers to') && text.startsWith('RFQ 12') ? { sourceReference: 'RFQ 12/2025' } : {};
      expect(verify(text, text, over), text).toEqual({ status: 'deferred', reason });
    }
    // The review case: a valid-looking digest and span 0-25 on "These are different cases".
    const a = matter('m-a', { anchors: [anchor('dpw', 'RFQ-12-2025')] });
    const forged = { matterId: 'm-a', targetReference: 'RFQ 12/2025', sourceIdentity: 'pmg_content', sourceRecordId: 'pmg-1',
      sourceSha256: 'a'.repeat(64), spanStart: 0, spanEnd: 25, passage: 'These are different cases',
      spanSha256: 'b'.repeat(64) } as unknown as VerifiedMatterCrossReference;
    expect(classifyMatterPair(a, matter('m-b', { explicitReferences: [forged] }))).toEqual({ relation: 'distinct', basis: 'none' });
  });

  it('rejects a claim whose source text, span or hashes do not check out', () => {
    const passage = 'tender RFQ 19/2025, also known as RFQ 12/2025, was cancelled';
    const ok = claimFor(SOURCE, passage);
    const cases: Array<[Partial<MatterCrossReferenceClaim>, string, string?]> = [
      [{ sourceSha256: sha256(`${SOURCE} `) }, 'SOURCE_HASH_MISMATCH'],
      [{}, 'SOURCE_HASH_MISMATCH', `${SOURCE} edited`],
      [{ spanStart: ok.spanStart + 1 }, 'PASSAGE_MISMATCH'],
      [{ spanEnd: ok.spanEnd - 1 }, 'PASSAGE_MISMATCH'],
      [{ passage: passage.replace('12', '13') }, 'PASSAGE_MISMATCH'],
      [{ spanSha256: sha256('something else') }, 'SPAN_HASH_MISMATCH'],
      [{ spanStart: -1 }, 'SPAN_INVALID'],
      [{ spanEnd: Array.from(SOURCE).length + 1 }, 'SPAN_INVALID'],
      [{ spanEnd: ok.spanStart }, 'SPAN_INVALID'],
      [{ spanStart: 1.5 }, 'SPAN_INVALID'],
      [{ sourceSha256: 'A'.repeat(64) }, 'PROVENANCE_INVALID'],
      [{ spanSha256: 'nothex' }, 'PROVENANCE_INVALID'],
      [{ sourceRecordId: ' ' }, 'PROVENANCE_INVALID'],
      [{ sourceIdentity: '' }, 'PROVENANCE_INVALID'],
      [{ matterId: '' }, 'PROVENANCE_INVALID'],
      [{ targetReference: ' ' }, 'PROVENANCE_INVALID'],
    ];
    for (const [over, reason, text] of cases) {
      expect(verifyMatterCrossReference({ ...ok, ...over }, text ?? SOURCE), JSON.stringify(over)).toEqual({ status: 'rejected', reason });
    }
    // Spans count characters as Array.from does: the emoji before the passage is one character.
    expect(verifyMatterCrossReference(ok, SOURCE).status).toBe('verified');
    expect(verifyMatterCrossReference({ ...ok, spanStart: ok.spanStart + 1, spanEnd: ok.spanEnd + 1 }, SOURCE).status).toBe('rejected');
  });

  it('accepts only references the verifier produced, and only for the matter and reference they name', () => {
    const a = matter('m-a', { anchors: [anchor('dpw', 'RFQ-12-2025')] });
    const ref = verified(SOURCE, 'tender RFQ 19/2025, also known as RFQ 12/2025, was cancelled');
    expect(Object.isFrozen(ref)).toBe(true);
    // A copy or a hand-built object with identical fields is not verified.
    expect(classifyMatterPair(a, matter('m-b', { explicitReferences: [{ ...ref }] })).relation).toBe('distinct');
    // Pointed at another matter, or at a matter whose anchors do not carry the named reference.
    const other = matter('m-c', { anchors: [anchor('dpw', 'RFQ-12-2025')] });
    expect(classifyMatterPair(other, matter('m-b', { explicitReferences: [ref] })).relation).toBe('distinct');
    const wrongAnchor = matter('m-a', { anchors: [anchor('dpw', 'RFQ-77-2025')] });
    expect(classifyMatterPair(wrongAnchor, matter('m-b', { explicitReferences: [ref] })).relation).toBe('distinct');
    const blankScope = matter('m-a', { anchors: [anchor('', 'RFQ-12-2025')] });
    expect(classifyMatterPair(blankScope, matter('m-b', { explicitReferences: [ref] })).relation).toBe('distinct');
    expect(classifyMatterPair(a, matter('m-b', { explicitReferences: [ref] }))).toEqual({ relation: 'same', basis: 'explicit_reference' });
  });

  it('never treats anchors with a blank authority, jurisdiction, record type or reference as the same', () => {
    for (const blank of [anchor('', 'RFQ-12-2025'), anchor('saps', 'RFQ-12-2025', ' '),
      anchor('saps', 'RFQ-12-2025', 'tender', '  '), anchor('saps', ' / - ')]) {
      const a = matter('m-a', { anchors: [blank] });
      const b = matter('m-b', { anchors: [{ ...blank }] });
      expect(classifyMatterPair(a, b), JSON.stringify(blank)).toEqual({ relation: 'distinct', basis: 'none' });
    }
  });

  it('still matches a complete shared anchor when another anchor on the matter is incomplete', () => {
    const a = matter('m-a', { anchors: [anchor('', 'X-1'), anchor('saps', 'RFQ-12-2025')] });
    const b = matter('m-b', { anchors: [anchor('', 'X-1'), anchor('SAPS ', 'rfq 12/2025')] });
    expect(classifyMatterPair(a, b)).toEqual({ relation: 'same', basis: 'shared_hard_anchor' });
  });
});

describe('parliamentary question references carry their year (finding 15)', () => {
  const spellings = ['Question 101/2026', 'Question 101 of 2026', 'Q101/2026', 'Question No. 101 (2026)', 'question no 101-2026', 'QUESTION 101, 2026'];
  it('keys every year-qualified spelling as one question', () => {
    for (const spelling of spellings) expect(normalizeMatterReference(spelling)).toBe('QUESTION-101-2026');
  });
  it('keeps different numbers and different years apart, and never alters digits', () => {
    expect(normalizeMatterReference('Question 101/2025')).toBe('QUESTION-101-2025');
    expect(normalizeMatterReference('Question 012/2026')).toBe('QUESTION-012-2026');
    expect(normalizeMatterReference('Question 1011/2026')).not.toBe(normalizeMatterReference('Question 101/2026'));
  });
  it('is idempotent on stored keys and leaves other references as before', () => {
    expect(normalizeMatterReference('QUESTION-101-2026')).toBe('QUESTION-101-2026');
    expect(normalizeMatterReference('RFQ 12/2025')).toBe('RFQ-12-2025');
    expect(normalizeMatterReference('Proclamation R. 24 of 2020')).toBe('PROCLAMATION-R-24-OF-2020');
    expect(normalizeMatterReference('Question 101')).toBe('QUESTION-101');
  });
  it('refuses a year in a question record type and a question reference without a year', () => {
    expect(questionAnchorProblem('oral question 2026', 'Question 101/2026')).toBe('MATTER_RECORD_TYPE_HAS_YEAR');
    expect(questionAnchorProblem('oral question', 'Question 101')).toBe('MATTER_QUESTION_YEAR_REQUIRED');
    expect(questionAnchorProblem('written question', 'Question 101 of 2026')).toBeNull();
    expect(questionAnchorProblem('tender', 'RFQ 12/2025')).toBeNull();
  });
  it('keeps the National Assembly and NCOP Question 101/2026 as different matters', () => {
    const na = anchor('national assembly', normalizeMatterReference('Question 101/2026'), 'oral question', 'za');
    const ncop = { ...na, issuingAuthority: 'national council of provinces' };
    expect(classifyMatterPair(matter('m-na', { anchors: [na] }), matter('m-ncop', { anchors: [ncop] })).relation).not.toBe('same');
    const spelledOtherwise = { ...na, normalizedReference: normalizeMatterReference('Q101/2026') };
    expect(classifyMatterPair(matter('m-na', { anchors: [na] }), matter('m-na2', { anchors: [spelledOtherwise] })).relation).toBe('same');
  });
  it('ignores a question anchor that keeps the year in its record type', () => {
    const bad = anchor('national assembly', 'QUESTION-101', 'oral question 2026', 'za');
    expect(classifyMatterPair(matter('m-1', { anchors: [bad] }), matter('m-2', { anchors: [bad] })).relation).not.toBe('same');
  });
});
