import type { M2CabinetIdentityDecision, M2CabinetRow } from './m2-publication-contract';
import { publicationValueHash } from './publication-package';

export function cabinetIdentitySourceClaim(row: M2CabinetRow) {
  const data = { ...row.data, parliamentKey: null, matchType: null };
  delete data.canonicalId;
  return publicationValueHash({ kind: row.kind, data, source: row.source, dependencies: row.dependencies });
}

export function cabinetLabelHeld({ office, listedOffice, portfolio, hold }: M2CabinetRow['data']) {
  return !!(hold || !office || office !== listedOffice
    || (['minister', 'deputy_minister'].includes(office) && !portfolio));
}

export function matchesCabinetDecision(row: M2CabinetRow, decision: M2CabinetIdentityDecision) {
  return decision.profile === row.source.locator && decision.claimSha256 === cabinetIdentitySourceClaim(row);
}
