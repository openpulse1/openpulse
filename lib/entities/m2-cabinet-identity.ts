import type { M2CabinetIdentityDecision, M2CabinetLabelDecision, M2CabinetRow } from './m2-publication-contract';
import { proposeCanonicalId, publicationValueHash } from './publication-package';

export function cabinetSourceClaim(row: M2CabinetRow) {
  const data = { ...row.data };
  if (data.matchType === 'founder') {
    data.parliamentKey = null;
    data.matchType = null;
    delete data.canonicalId;
  }
  delete data.founderLabel;
  return publicationValueHash({ kind: row.kind, data, source: row.source, dependencies: row.dependencies });
}

export function cabinetLabelComplete({ office, portfolio }: Pick<M2CabinetRow['data'], 'office' | 'portfolio'>) {
  return office !== null && (!['minister', 'deputy_minister'].includes(office) || !!portfolio);
}

export function cabinetLabelHeld({ office, listedOffice, portfolio, hold }: M2CabinetRow['data']) {
  return !!hold || office !== listedOffice || !cabinetLabelComplete({ office, portfolio });
}

export function matchesCabinetDecision(row: M2CabinetRow, decision: M2CabinetIdentityDecision | M2CabinetLabelDecision) {
  return decision.profile === row.source.locator && decision.claimSha256 === cabinetSourceClaim(row);
}

export function proposeCabinetPersonId(profile: string | null) {
  return proposeCanonicalId(publicationValueHash(['m2-cabinet-profile', profile]));
}

// A shared surname and given-name token or prefix can block creation. It cannot establish identity.
export function possibleCabinetNameVariant(name: string, other: string) {
  if (!name || !other) return false;
  if (name === other) return true;
  const left = name.split(' ');
  const right = other.split(' ');
  return left.at(-1) === right.at(-1) && left.slice(0, -1).some(part => right.slice(0, -1).some(candidate =>
    part === candidate || (part.length >= 4 && candidate.length >= 4 && part.slice(0, 4) === candidate.slice(0, 4))));
}
