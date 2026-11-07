import { describe, expect, it } from 'vitest';
import {
  classifyMatterPair, normalizeMatterReference, type MatterExplicitReference, type MatterRecord,
} from '@/lib/entities/matters';

const anchor = (issuingAuthority: string, normalizedReference: string, recordType = 'tender', jurisdiction = 'national') =>
  ({ issuingAuthority, jurisdiction, recordType, normalizedReference });

// A cross-reference read from a held source row: table, row id, text hash and the located passage.
const crossRef = (matterId: string, passage: string, over: Partial<MatterExplicitReference> = {}): MatterExplicitReference =>
  ({ matterId, sourceIdentity: 'pmg_content', sourceRecordId: 'pmg-311', sourceSha256: 'a'.repeat(64),
    spanStart: 40, spanEnd: 40 + Array.from(passage).length, passage, ...over });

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

  it('(c) links matters when a source explicitly says one refers to the other', () => {
    const a = matter('m-a', { anchors: [anchor('dpw', 'RFQ-12-2025')] });
    const b = matter('m-b', {
      anchors: [anchor('parliament', 'NA-QUESTION-311', 'question')],
      explicitReferences: [crossRef('m-a', 'the department awarded tender RFQ 12/2025')],
    });
    expect(classifyMatterPair(a, b)).toEqual({ relation: 'same', basis: 'explicit_reference' });
    expect(classifyMatterPair(b, a)).toEqual({ relation: 'same', basis: 'explicit_reference' });
  });

  it('lets an explicit cross-reference connect matters even when their anchors come from different authorities', () => {
    const a = matter('m-a', { anchors: [anchor('dpw', 'RFQ-12-2025')] });
    const b = matter('m-b', {
      anchors: [anchor('saps', 'RFQ-12-2025')],
      explicitReferences: [crossRef('m-a', 'the same tender', { sourceIdentity: 'articles', sourceRecordId: 'news-9' })],
    });
    expect(classifyMatterPair(a, b).basis).toBe('explicit_reference');
  });

  it('never treats shared dates or participants alone as the same matter', () => {
    const a = matter('m-a', { participantIds: ['p-1'] });
    const b = matter('m-b', { participantIds: ['p-1'] });
    expect(classifyMatterPair(a, b)).toEqual({ relation: 'potential', basis: 'subject_overlap' });
  });

  it('ignores an explicit reference without a source record or passage', () => {
    const a = matter('m-a');
    const b = matter('m-b', { explicitReferences: [crossRef('m-a', 'x', { sourceRecordId: '' })] });
    expect(classifyMatterPair(a, b).relation).toBe('distinct');
  });

  it('never accepts a cross-reference from text alone, without the record and located passage', () => {
    const a = matter('m-a');
    const textOnly = { matterId: 'm-a', sourceRecordId: 'pmg-311', passage: 'refers to tender RFQ 12/2025' } as unknown as MatterExplicitReference;
    const bad: Array<Partial<MatterExplicitReference>> = [
      { sourceIdentity: ' ' },
      { sourceRecordId: ' ' },
      { sourceSha256: 'not-a-hash' },
      { sourceSha256: 'A'.repeat(64) },
      { spanStart: -1 },
      { spanEnd: 40 },
      { spanStart: 40.5 },
      { spanEnd: 40 + 3 }, // passage length does not match the span
      { passage: '   ', spanEnd: 43 },
      { spanStart: 0, spanEnd: 4001, passage: 'x'.repeat(4001) },
    ];
    expect(classifyMatterPair(a, matter('m-b', { explicitReferences: [textOnly] })).relation).toBe('distinct');
    for (const over of bad) {
      const b = matter('m-b', { explicitReferences: [crossRef('m-a', 'refers to tender RFQ 12/2025', over)] });
      expect(classifyMatterPair(a, b).relation, JSON.stringify(over)).toBe('distinct');
    }
    const ok = matter('m-b', { explicitReferences: [crossRef('m-a', 'refers to tender RFQ 12/2025')] });
    expect(classifyMatterPair(a, ok)).toEqual({ relation: 'same', basis: 'explicit_reference' });
  });

  it('counts passage length in characters, as the held-text spans do', () => {
    const a = matter('m-a');
    const b = matter('m-b', { explicitReferences: [crossRef('m-a', 'Ms Adèle Witness 👍 testified')] });
    expect(classifyMatterPair(a, b).basis).toBe('explicit_reference');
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
