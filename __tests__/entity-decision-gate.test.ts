import { describe, expect, it } from 'vitest';
import { gateIdentityProposal, gateMatterProposal, type Proposal } from '@/lib/entities/decision-gate';
import { classifyMatterPair, type MatterRecord, type MatterPairResult } from '@/lib/entities/matters';

const proposal = (changes: Partial<Proposal> = {}): Proposal => ({ kind: 'identity', choice: 'c1', probability: 0.95, margin: 0.9, latencyMs: 10, ...changes });
const context = (exactlyOneDeterministicMatch = true, confirmingFact = true, minProbability = 0.9, minMargin = 0.5) => ({
  exactlyOneDeterministicMatch, confirmingFact, thresholds: { minProbability, minMargin },
  deterministicEntityId: 'person-a' as string | null,
  optionToEntity: { c1: 'person-a', c3: 'person-c' } as Record<string, string | null>,
});
const expectedOutcome = (p: Proposal | Error, ctx = context()) => gateIdentityProposal(p, ctx).outcome;
const same: MatterPairResult = { relation: 'same', basis: 'shared_hard_anchor' };
const potential: MatterPairResult = { relation: 'potential', basis: 'subject_overlap' };
const distinct: MatterPairResult = { relation: 'distinct', basis: 'none' };
const matterProposal = (changes: Partial<Proposal> = {}) => proposal({ kind: 'matter', choice: 'explicitly_same', ...changes });

describe('gateIdentityProposal', () => {
  it('reviews a confident c3 choice that conflicts with deterministic c1 despite all confirmation flags', () => {
    expect(gateIdentityProposal(proposal({ choice: 'c3' }), context())).toEqual({
      outcome: 'review', reason: 'CHOICE_CONFLICTS_DETERMINISTIC',
    });
  });

  it('auto-links the same confident proposal only when c1 maps to the deterministic identity', () => {
    expect(expectedOutcome(proposal({ choice: 'c1' }))).toBe('auto_link');
  });

  const missingMappings: Record<string, string | null>[] = [
    {}, { c1: 'person-a' }, { c3: null }, { c3: '' }, { c3: '   ' },
  ];
  it.each(missingMappings)('reviews a clear c3 choice with missing or unknown mapping %j', (optionToEntity) => {
    expect(expectedOutcome(proposal({ choice: 'c3' }), { ...context(), optionToEntity })).toBe('review');
  });

  it('reviews a matching-looking inherited entry instead of treating it as a supplied mapping', () => {
    const optionToEntity = Object.create({ c3: 'person-a' }) as Record<string, string | null>;
    expect(expectedOutcome(proposal({ choice: 'c3' }), { ...context(), optionToEntity })).toBe('review');
  });

  it.each([undefined, null])('reviews a legacy context without an option map: %s', (optionToEntity) => {
    const legacy = context();
    Reflect.set(legacy, 'optionToEntity', optionToEntity);
    expect(expectedOutcome(proposal(), legacy)).toBe('review');
  });

  it.each([null, '', '   '])('never auto-links without a valid deterministic identity: %s', (deterministicEntityId) => {
    expect(expectedOutcome(proposal(), { ...context(), deterministicEntityId })).toBe('review');
    expect(expectedOutcome(proposal(), { ...context(), deterministicEntityId, optionToEntity: { c1: deterministicEntityId } })).toBe('review');
  });

  it('keeps errors, near-ties and abstentions unresolved even when identity bindings conflict', () => {
    const ctx = context();
    for (const p of [new Error('DECISION_HTTP_503'), proposal({ choice: 'c3', margin: 0.299999 }),
      proposal({ choice: 'neither' }), proposal({ choice: 'insufficient_evidence' })]) {
      expect(expectedOutcome(p, ctx)).toBe('unresolved');
    }
  });

  it.each(['DECISION_HTTP_503', 'DECISION_TIMEOUT', 'INVALID_DECISION_RESPONSE'])('leaves %s unresolved with a reason that contains no source text', (code) => {
    const result = gateIdentityProposal(new Error(code + ': private source passage'), context());
    expect(result.outcome).toBe('unresolved');
    expect(result.reason.length).toBeGreaterThan(0);
    expect(result.reason).not.toContain('private source passage');
  });

  it.each([
    [false, false, 'review'], [false, true, 'review'], [true, false, 'review'], [true, true, 'auto_link'],
  ] as const)('requires deterministic single match=%s and confirming fact=%s for %s', (single, fact, outcome) => {
    expect(expectedOutcome(proposal(), context(single, fact))).toBe(outcome);
  });

  it('sends a clear but unconfirmed 0.8/0.6 choice to review', () => {
    expect(expectedOutcome(proposal({ probability: 0.8, margin: 0.6 }), context(true, false))).toBe('review');
  });

  it('leaves a 0.55/0.1 near-tie unresolved even with both deterministic confirmations', () => {
    expect(expectedOutcome(proposal({ probability: 0.55, margin: 0.1 }))).toBe('unresolved');
  });

  it.each(['neither', 'insufficient_evidence'])('never links the abstention %s', (choice) => {
    expect(expectedOutcome(proposal({ choice, probability: 1, margin: 1 }))).toBe('unresolved');
  });

  it.each([[0.899999, 'review'], [0.9, 'auto_link'], [0.900001, 'auto_link']] as const)('handles probability %s at the exact 0.9 boundary', (probability, outcome) => {
    expect(expectedOutcome(proposal({ probability, margin: 0.5 }))).toBe(outcome);
  });
  it.each([[0.499999, 'review'], [0.5, 'auto_link'], [0.500001, 'auto_link']] as const)('handles margin %s at the exact 0.5 boundary', (margin, outcome) => {
    expect(expectedOutcome(proposal({ probability: 0.9, margin }))).toBe(outcome);
  });
  it.each([[0.299999, 'unresolved'], [0.3, 'review'], [0.300001, 'review']] as const)('handles margin %s at the strict 0.3 near-tie boundary', (margin, outcome) => {
    expect(expectedOutcome(proposal({ probability: 0.9, margin }))).toBe(outcome);
  });

  it('cannot weaken either fixed floor through configured thresholds', () => {
    expect(expectedOutcome(proposal({ probability: 0.899999 }), context(true, true, 0, 0))).toBe('review');
    expect(expectedOutcome(proposal({ probability: 0.99, margin: 0.499999 }), context(true, true, 0, 0))).toBe('review');
    expect(expectedOutcome(proposal({ probability: 0.9, margin: 0.5 }), context(true, true, 0, 0))).toBe('auto_link');
  });

  it('honours stricter configured thresholds at their exact boundaries', () => {
    const ctx = context(true, true, 0.95, 0.75);
    expect(expectedOutcome(proposal({ probability: 0.949999, margin: 0.9 }), ctx)).toBe('review');
    expect(expectedOutcome(proposal({ probability: 0.99, margin: 0.749999 }), ctx)).toBe('review');
    expect(expectedOutcome(proposal({ probability: 0.95, margin: 0.75 }), ctx)).toBe('auto_link');
  });

  it.each(['c0', 'c9', 'c01', 'invented', 'stated', ''])('leaves unsupported choice %s unresolved', (choice) => {
    expect(expectedOutcome(proposal({ choice }))).toBe('unresolved');
  });
  it('allows every bounded positive candidate option', () => {
    for (let i = 1; i <= 8; i++) {
      const choice = `c${i}`;
      const ctx = { ...context(), deterministicEntityId: `person-${i}`, optionToEntity: { [choice]: `person-${i}` } };
      expect(expectedOutcome(proposal({ choice }), ctx)).toBe('auto_link');
    }
  });
  it.each([
    { probability: NaN }, { probability: Infinity }, { probability: -0.1 }, { probability: 1.1 },
    { margin: NaN }, { margin: Infinity }, { margin: -0.1 }, { margin: 1.1 },
    { latencyMs: NaN }, { latencyMs: -1 }, { kind: 'matter' as const },
  ])('fails closed on malformed or wrong-kind proposal %j', (changes) => {
    expect(expectedOutcome(proposal(changes))).toBe('unresolved');
  });
  it.each([NaN, Infinity, -0.1, 1.1])('fails closed on invalid configured threshold %s', (threshold) => {
    expect(expectedOutcome(proposal(), context(true, true, threshold, 0.5))).toBe('unresolved');
    expect(expectedOutcome(proposal(), context(true, true, 0.9, threshold))).toBe('unresolved');
  });
});

describe('gateMatterProposal', () => {
  it.each([potential, distinct])('never upgrades deterministic $relation to same', (deterministic) => {
    expect(gateMatterProposal(matterProposal({ probability: 1, margin: 1 }), deterministic)).toBe(deterministic.relation);
  });
  it('sends a clear unrelated conflict with deterministic same to review', () => {
    expect(gateMatterProposal(matterProposal({ choice: 'unrelated' }), same)).toBe('review');
  });
  it('sends a clear subject-overlap-only conflict with deterministic same to review', () => {
    expect(gateMatterProposal(matterProposal({ choice: 'subject_overlap_only' }), same)).toBe('review');
  });
  it.each([same, potential, distinct])('keeps deterministic $relation on errors, near ties, abstentions and malformed proposals', (deterministic) => {
    for (const p of [new Error('DECISION_HTTP_503'), new Error('DECISION_TIMEOUT'), matterProposal({ margin: 0.299999 }),
      matterProposal({ choice: 'insufficient_evidence' }), matterProposal({ probability: NaN }), matterProposal({ margin: Infinity }),
      matterProposal({ choice: 'c1' }), proposal()]) {
      expect(gateMatterProposal(p, deterministic)).toBe(deterministic.relation);
    }
  });
  it.each([[0.299999, 'same'], [0.3, 'review'], [0.300001, 'review']] as const)('handles the strict 0.3 matter near-tie boundary at %s', (margin, outcome) => {
    expect(gateMatterProposal(matterProposal({ choice: 'unrelated', margin }), same)).toBe(outcome);
  });
  it('preserves shared-anchor and explicit-reference same results when supported', () => {
    expect(gateMatterProposal(matterProposal(), same)).toBe('same');
    expect(gateMatterProposal(matterProposal(), { relation: 'same', basis: 'explicit_reference' })).toBe('same');
  });
  it('cannot join identical reference numbers from different authorities through a model proposal', () => {
    const a: MatterRecord = { id: 'a', anchors: [{ issuingAuthority: 'Authority A', jurisdiction: 'national', recordType: 'tender', normalizedReference: 'RFQ-12-2025' }], explicitReferences: [], participantIds: [], departments: [], topics: [] };
    const b: MatterRecord = { ...a, id: 'b', anchors: [{ ...a.anchors[0], issuingAuthority: 'Authority B' }] };
    const result = classifyMatterPair(a, b);
    expect(result.relation).toBe('distinct');
    expect(gateMatterProposal(matterProposal({ probability: 1, margin: 1 }), result)).toBe('distinct');
  });
});
