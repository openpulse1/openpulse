import { describe, expect, it } from 'vitest';
import { classifyMatterPair, normalizeMatterReference, type MatterRecord } from '@/lib/entities/matters';

const anchor = (issuingAuthority: string, normalizedReference: string, recordType = 'tender', jurisdiction = 'national') =>
  ({ issuingAuthority, jurisdiction, recordType, normalizedReference });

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
      explicitReferences: [{ matterId: 'm-a', sourceRecordId: 'pmg-311', passage: 'the department awarded tender RFQ 12/2025' }],
    });
    expect(classifyMatterPair(a, b)).toEqual({ relation: 'same', basis: 'explicit_reference' });
    expect(classifyMatterPair(b, a)).toEqual({ relation: 'same', basis: 'explicit_reference' });
  });

  it('lets an explicit cross-reference connect matters even when their anchors come from different authorities', () => {
    const a = matter('m-a', { anchors: [anchor('dpw', 'RFQ-12-2025')] });
    const b = matter('m-b', {
      anchors: [anchor('saps', 'RFQ-12-2025')],
      explicitReferences: [{ matterId: 'm-a', sourceRecordId: 'news-9', passage: 'the same tender' }],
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
    const b = matter('m-b', { explicitReferences: [{ matterId: 'm-a', sourceRecordId: '', passage: 'x' }] });
    expect(classifyMatterPair(a, b).relation).toBe('distinct');
  });
});
