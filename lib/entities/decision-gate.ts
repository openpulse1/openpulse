import type { classifyMatterPair } from './matters';

export type Proposal = { kind: 'identity' | 'matter' | 'relationship'; choice: string; probability: number; margin: number; latencyMs: number };
type IdentityContext = { exactlyOneDeterministicMatch: boolean; confirmingFact: boolean;
  deterministicEntityId: string | null; optionToEntity: Record<string, string | null>;
  thresholds: { minProbability: number; minMargin: number } };
type IdentityGateResult = { outcome: 'auto_link' | 'review' | 'unresolved'; reason: string };

const inUnitInterval = (value: number): boolean => Number.isFinite(value) && value >= 0 && value <= 1;

function validProposal(p: Proposal | Error, kind: Proposal['kind']): p is Proposal {
  if (!p || p instanceof Error) return false;
  return p.kind === kind && typeof p.choice === 'string' && [p.probability, p.margin].every(inUnitInterval)
    && Number.isFinite(p.latencyMs) && p.latencyMs >= 0;
}

function identityBindingFailure(choice: string, ctx: IdentityContext): string | null {
  // I require a supplied mapping and compare permanent IDs without normalization.
  const selectedId = ctx.optionToEntity && Object.hasOwn(ctx.optionToEntity, choice)
    ? ctx.optionToEntity[choice] : undefined;
  if (typeof selectedId !== 'string' || !selectedId.trim()) return 'CHOICE_MAPPING_MISSING';
  if (typeof ctx.deterministicEntityId !== 'string' || !ctx.deterministicEntityId.trim()) return 'DETERMINISTIC_IDENTITY_MISSING';
  return selectedId === ctx.deterministicEntityId ? null : 'CHOICE_CONFLICTS_DETERMINISTIC';
}

export function gateIdentityProposal(p: Proposal | Error, ctx: IdentityContext): IdentityGateResult {
  if (p instanceof Error) return { outcome: 'unresolved', reason: 'DECISION_ERROR' };
  if (!validProposal(p, 'identity')) return { outcome: 'unresolved', reason: 'INVALID_IDENTITY_PROPOSAL' };
  if (p.margin < 0.3) return { outcome: 'unresolved', reason: 'NEAR_TIE' };
  if (!/^c[1-8]$/.test(p.choice)) return { outcome: 'unresolved', reason: 'NO_SUPPORTED_IDENTITY' };
  if (!ctx.thresholds || ![ctx.thresholds.minProbability, ctx.thresholds.minMargin].every(inUnitInterval)) {
    return { outcome: 'unresolved', reason: 'INVALID_THRESHOLDS' };
  }
  const bindingFailure = identityBindingFailure(p.choice, ctx);
  if (bindingFailure) return { outcome: 'review', reason: bindingFailure };
  if (ctx.exactlyOneDeterministicMatch !== true || ctx.confirmingFact !== true) {
    return { outcome: 'review', reason: 'DETERMINISTIC_CONFIRMATION_REQUIRED' };
  }
  // I keep the fixed floors even when configured thresholds are lower.
  const minProbability = Math.max(0.9, ctx.thresholds.minProbability);
  const minMargin = Math.max(0.5, ctx.thresholds.minMargin);
  if (p.probability < minProbability || p.margin < minMargin) return { outcome: 'review', reason: 'BELOW_AUTO_LINK_THRESHOLDS' };
  return { outcome: 'auto_link', reason: 'DETERMINISTIC_MATCH_CONFIRMED' };
}

export function gateMatterProposal(p: Proposal | Error, deterministic: ReturnType<typeof classifyMatterPair>): 'same' | 'potential' | 'distinct' | 'review' {
  if (!validProposal(p, 'matter') || p.margin < 0.3) return deterministic.relation;
  // I send clear conflicts to review; abstention cannot erase deterministic evidence.
  if (deterministic.relation === 'same' && (p.choice === 'unrelated' || p.choice === 'subject_overlap_only')) return 'review';
  return deterministic.relation;
}
