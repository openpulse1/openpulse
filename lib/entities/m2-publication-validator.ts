import { INSTITUTION_BODIES } from './connectors/institutions';
import { z } from 'zod';
import {
  cabinetLabelComplete, cabinetLabelHeld, cabinetSourceClaim, matchesCabinetDecision,
  proposeCabinetPersonId,
} from './m2-cabinet-identity';
import { m2PersonNameCandidate } from './m2-person-name';
import { normalizeEntityName } from '@/lib/ai/entity-name-matcher';
import { PARLIAMENT_POLICY } from './connectors/parliament';
import { parliamentNameKey } from './connectors/parliament-roster';
import { normalizeMatterReference, questionAnchorProblem } from './matters';
import { proposeCanonicalId, publicationValueHash } from './publication-package';
import {
  m2EnvelopeSchema, m2PayloadSchema, m2StrictEnvelopeSchema, m2Timestamp, m2ValidationEvidence, rosterSourceUrl,
  type M2CabinetIdentityDecision, type M2CabinetRow, type M2CanonicalSnapshot, type M2Row,
} from './m2-publication-contract';
import { rosterNameMatches, type M2ReuseDecision } from './m2-identity-plan';
import { adaptM2Rehearsal } from './m2-rehearsal-adapter';

const MS_PER_DAY = 86_400_000;
const DIRECTORY_MAX_AGE = PARLIAMENT_POLICY.maxAgeDays * MS_PER_DAY;
const captureKey = (url: string, sha256: string, capturedAt: string) => publicationValueHash([url, sha256, capturedAt]);

type Refusal =
  | 'LEGACY_AUDIT_ONLY' | 'DIRECTORY_DEPARTURE_WINDOW_INVALID' | 'DIRECTORY_STATUS_CONFLICT' | 'DIRECTORY_PRESENCE_PROOF_MISSING'
  | 'PROCLAMATION_PROOF_MISSING' | 'ROSTER_LINK_UNRESOLVED' | 'TIER_C_GAP' | 'CABINET_IDENTITY_GAP' | 'CABINET_IDENTITY_MISMATCH' | 'CABINET_IDENTITY_DUPLICATE' | 'CABINET_LABEL_HOLD'
  | 'CABINET_LABEL_MISMATCH' | 'CABINET_NEW_PERSON_ID_MISMATCH' | 'CABINET_NEW_PERSON_CANDIDATE'
  | 'ROSTER_LINK_REFUSED' | 'ROSTER_EXACT_MISMATCH' | 'REVIEW_ONLY_ROW' | 'DUPLICATE_RECORD' | 'DUPLICATE_CANONICAL_CLAIM'
  | 'SOURCE_URL_MISSING' | 'SOURCE_URL_MISMATCH' | 'CAPTURE_MISSING' | 'CAPTURE_UNVERIFIED' | 'CAPTURE_CLAIM_MISMATCH'
  | 'CAPTURE_REVOKED' | 'CAPTURE_IN_FUTURE' | 'CAPTURE_EXPIRED'
  | 'FOUNDER_REVIEW_MISSING' | 'FOUNDER_REVIEW_MISMATCH' | 'FOUNDER_REVIEW_DATE_INVALID'
  | 'OFFICE_REVIEW_EXPIRED' | 'OFFICE_REVIEW_NOT_STARTED' | 'OFFICE_REVIEW_INVALID' | 'TERM_DATES_INVALID'
  | 'CANONICAL_SNAPSHOT_MISSING' | 'CANONICAL_IDENTITY_MISSING' | 'CANONICAL_CONFLICT' | 'CANONICAL_NAME_CANDIDATE'
  | 'CANONICAL_REUSE_REVIEW_REQUIRED' | 'CANONICAL_REUSE_MISMATCH' | 'COMMISSION_BODY_UNRESOLVED'
  | 'MATTER_REVIEW_HELD' | 'MATTER_ANCHOR_MISSING' | 'MATTER_ANCHOR_INVALID' | 'DEPENDENCY_MISMATCH' | 'CORRECTION_TARGET_CHANGED'
  | 'CORRECTION_REPLACEMENT_REFUSED' | 'HEAD_SUPERSESSION_REQUIRED';

type RowResult = {
  kind: M2Row['kind'];
  index: number;
  claimSha256: string;
  codes: Set<Refusal>;
  officeReviewCurrent?: boolean;
  rosterIdentity?: { authorityKey: string; canonicalId: string; rosterClaimSha256: string };
  cabinetIdentity?: { authorityKey: string | null; canonicalId: string; createPerson?: true };
};
type GlobalRefusal = 'VALIDATION_TIME_INVALID' | 'PACKAGE_SCHEMA_INVALID' | 'PACKAGE_HASH_MISMATCH'
  | 'EVIDENCE_SCHEMA_INVALID' | 'DUPLICATE_EVIDENCE_RECEIPT' | 'CANONICAL_SNAPSHOT_HASH_MISMATCH' | 'CANONICAL_SNAPSHOT_INVALID';

const result = (code: GlobalRefusal) => ({ verdict: 'refused' as const, code, rows: [], passed: 0, refused: 0, byKind: {}, byCode: {} });

export function m2ClaimHash(row: M2Row) {
  return publicationValueHash({ kind: row.kind, data: row.data, source: row.source, dependencies: row.dependencies });
}

export const commissionPersonAuthorityKey = (bodyKey: string, name: string) =>
  publicationValueHash(['m2-commission-person', bodyKey, normalizeEntityName(name)]);

export const institutionHeadAuthorityKey = (bodyKey: string, name: string) =>
  publicationValueHash(['m2-institution-head', bodyKey, normalizeEntityName(name)]);

type CommissionRole = Extract<M2Row, { kind: 'commission_office_holder' | 'commission_participant' }>;
type Anchor = NonNullable<Extract<M2Row, { kind: 'matter_candidate' }>['data']['anchor']>;
function anchorKey(anchor: Anchor) {
  return publicationValueHash([anchor.issuingAuthority.trim().toLowerCase(), anchor.jurisdiction.trim().toLowerCase(),
    anchor.recordType.trim().toLowerCase(), normalizeMatterReference(anchor.reference)]);
}

function validAnchor(anchor: Anchor) {
  return Boolean(normalizeMatterReference(anchor.reference)) && !questionAnchorProblem(anchor.recordType, anchor.reference);
}

function groups<T>(items: readonly T[], key: (item: T) => string) {
  const index = new Map<string, T[]>();
  for (const item of items) {
    const value = key(item);
    const group = index.get(value) ?? [];
    group.push(item);
    index.set(value, group);
  }
  return index;
}

function uniqueIndex<T>(items: readonly T[], key: (item: T) => string) {
  const index = new Map(items.map(item => [key(item), item]));
  return index.size === items.length ? index : null;
}

function indexCanonical(snapshot: M2CanonicalSnapshot) {
  const ids = uniqueIndex(snapshot.entities, entity => entity.id);
  const keys = uniqueIndex(snapshot.entities.flatMap(entity => entity.authorityKeys.map(key => ({ key, entity }))), row => row.key);
  const anchors = uniqueIndex(snapshot.anchors, anchorKey);
  const versions = uniqueIndex(snapshot.revisions, revision => revision.recordKey);
  if (!ids || !keys || !anchors || !versions
    || snapshot.anchors.some(anchor => !validAnchor(anchor) || ids.get(anchor.canonicalId)?.type !== 'matter')) return null;
  const byName = groups(snapshot.entities.flatMap(entity =>
    [...new Set([entity.name, ...entity.aliases].map(normalizeEntityName))].map(name => ({ name, entity }))),
  row => row.name);
  const personNames = [...byName].filter(([, owners]) => owners.some(owner => owner.entity.type === 'person')).map(([name]) => name);
  return { ids, keys, anchors, versions, byName, personNames };
}
type Canonical = NonNullable<ReturnType<typeof indexCanonical>>;

function canonicalIdentity(canonical: Canonical, codes: Set<Refusal>, input: {
  authorityKey: string | null; canonicalId: string | null; name: string; type: 'person' | 'institution' | 'matter';
  allowNew?: boolean; alternateName?: string; matterAnchor?: Anchor;
}) {
  const { authorityKey, canonicalId, type, name, matterAnchor, allowNew } = input;
  const binding = authorityKey ? canonical.keys.get(authorityKey)?.entity : undefined;
  const anchor = matterAnchor ? canonical.anchors.get(anchorKey(matterAnchor)) : undefined;
  const boundId = binding?.id ?? anchor?.canonicalId;
  const nameKey = normalizeEntityName(name);
  const named = canonical.byName.get(nameKey) ?? [];
  const id = canonicalId ?? boundId;
  if (id) {
    if (!canonical.ids.has(id)) codes.add('CANONICAL_IDENTITY_MISSING');
    else if (compatibleCanonicalId(canonical, id, type, boundId, named)) return id;
    else codes.add('CANONICAL_CONFLICT');
    return null;
  }
  const proposedKey = authorityKey ?? (matterAnchor ? anchorKey(matterAnchor) : null);
  if (!allowNew || !proposedKey) {
    codes.add('CANONICAL_IDENTITY_MISSING');
    return null;
  }
  if (type === 'person' && canonical.personNames.some(candidate => m2PersonNameCandidate(name, candidate)
    || (input.alternateName !== undefined && m2PersonNameCandidate(input.alternateName, candidate)))) {
    codes.add('CANONICAL_NAME_CANDIDATE');
    return null;
  }
  const proposed = proposeCanonicalId(proposedKey);
  if (!nameKey || canonical.ids.has(proposed) || named.length) {
    codes.add('CANONICAL_CONFLICT');
    return null;
  }
  return proposed;
}

function compatibleCanonicalId(canonical: Canonical, id: string, type: string, boundId: string | undefined,
  named: { entity: { id: string } }[]) {
  if (canonical.ids.get(id)?.type !== type) return false;
  if (!boundId) return named.length === 1 && named[0].entity.id === id;
  return boundId === id && (type === 'matter' || named.some(item => item.entity.id === id));
}

type IdentityReuse = { decisions: Map<string, M2ReuseDecision>; snapshotSha256: string | null };

function rosterIdentity(row: Extract<M2Row, { kind: 'roster_link' }>, entry: RowResult,
  canonical: Canonical, reuse: IdentityReuse, day: string) {
  const { authorityKey, canonicalId } = row.data.identity;
  const boundId = authorityKey ? canonical.keys.get(authorityKey)?.entity.id : null;
  const decision = reuse.decisions.get(entry.claimSha256);
  if (decision) {
    const target = canonical.ids.get(decision.entityId);
    if (!authorityKey || decision.authorityKey !== authorityKey || boundId
      || decision.canonicalSnapshotSha256 !== reuse.snapshotSha256 || (canonicalId && canonicalId !== decision.entityId)
      || target?.type !== 'person' || target.authorityKeys.length || !rosterNameMatches(row, target)
      || decision.reviewedOn > day || (row.source.capturedAt && decision.reviewedOn < sastDay(Date.parse(row.source.capturedAt)))) {
      entry.codes.add('CANONICAL_REUSE_MISMATCH');
      return null;
    }
    return target.id;
  }
  if (canonicalId && !boundId && canonical.ids.has(canonicalId)) {
    entry.codes.add('CANONICAL_REUSE_REVIEW_REQUIRED');
    return null;
  }
  return canonicalIdentity(canonical, entry.codes, { ...row.data.identity, name: row.data.officialName,
    alternateName: row.data.rosterName, type: 'person', allowNew: true });
}

function headNameCandidates(canonical: Canonical, name: string) {
  const normalized = normalizeEntityName(name);
  const candidates = new Set<string>();
  for (const [alias, matches] of canonical.byName) {
    if (alias !== normalized && !m2PersonNameCandidate(name, alias)) continue;
    for (const { entity } of matches) if (entity.type === 'person') candidates.add(entity.id);
  }
  return candidates;
}

function headIdentity(row: Extract<M2Row, { kind: 'institution_head' }>, canonical: Canonical,
  codes: Set<Refusal>, person: FounderReceipt['personIdentity']) {
  const { identity, personName: name, bodyKey } = row.data;
  if (identity.canonicalId) return canonicalIdentity(canonical, codes, { ...identity, name, type: 'person' });
  const key = institutionHeadAuthorityKey(bodyKey, name);
  if (person?.kind !== 'new_person' || identity.authorityKey !== key) {
    codes.add('FOUNDER_REVIEW_MISMATCH');
    return null;
  }
  const proposed = proposeCanonicalId(key);
  const normalized = normalizeEntityName(name);
  if (!normalized || canonical.keys.has(key) || canonical.ids.has(proposed)
    || canonical.byName.get(normalized)?.some(match => match.entity.type !== 'person')) {
    codes.add('CANONICAL_CONFLICT');
    return null;
  }
  const candidates = headNameCandidates(canonical, name);
  for (const distinction of person.distinctFrom ?? []) {
    if (!candidates.delete(distinction.canonicalId)) codes.add('FOUNDER_REVIEW_MISMATCH');
  }
  if (candidates.size) codes.add('CANONICAL_NAME_CANDIDATE');
  return codes.size ? null : proposed;
}

function identityRow(row: M2Row, entry: RowResult, canonical: Canonical | null, reuse: IdentityReuse, day: string, decision: FounderReceipt | undefined) {
  const { codes } = entry;
  if (row.kind === 'review_only' || row.kind === 'roster_gap' || row.kind === 'roster_departure'
    || (row.kind === 'cabinet_entry' && !row.data.parliamentKey && !row.data.canonicalId)) return null;
  if (!canonical) codes.add('CANONICAL_SNAPSHOT_MISSING');
  if (!canonical) return null;
  switch (row.kind) {
    case 'roster_link':
      return rosterIdentity(row, entry, canonical, reuse, day);
    case 'institution_head':
      return headIdentity(row, canonical, codes, decision?.personIdentity);
    case 'office_fact':
      if (usesAdmittedRoster(row, canonical)) return null;
      return canonicalIdentity(canonical, codes, { ...row.data.identity, name: row.data.personName, type: 'person' });
    case 'commission_body':
      return canonicalIdentity(canonical, codes, { ...row.data.identity, name: row.data.name, type: 'institution', allowNew: true });
    case 'commission_office_holder':
    case 'commission_participant':
      if (decision?.personIdentity?.kind === 'roster_member' && row.data.identity.authorityKey
        && !canonical.keys.has(row.data.identity.authorityKey)) return null;
      return canonicalIdentity(canonical, codes, { ...row.data.identity, name: row.data.name, type: 'person',
        allowNew: decision?.personIdentity?.kind === 'new_person' });
    case 'matter_candidate':
      return row.data.anchor && validAnchor(row.data.anchor) ? canonicalIdentity(canonical, codes, {
        canonicalId: row.data.canonicalId, authorityKey: null, name: row.data.title, type: 'matter',
        allowNew: true, matterAnchor: row.data.anchor,
      }) : null;
    default:
      return null;
  }
}

function contentChecks(row: M2Row, entry: RowResult, day: string) {
  const { codes } = entry;
  const { data } = row;
  if ('effectiveDate' in data && data.effectiveDate && data.departureDate && data.effectiveDate > data.departureDate) {
    codes.add('TERM_DATES_INVALID');
  }
  switch (row.kind) {
    case 'roster_gap':
      codes.add(row.data.tier === 'C' ? 'TIER_C_GAP' : 'ROSTER_LINK_UNRESOLVED');
      break;
    case 'roster_link':
      if (!row.data.identity.authorityKey) codes.add('CANONICAL_IDENTITY_MISSING');
      if (row.data.matchTier === 'exact' && parliamentNameKey(row.data.officialName) !== parliamentNameKey(row.data.rosterName)) {
        codes.add('ROSTER_EXACT_MISMATCH');
      }
      break;
    case 'cabinet_entry':
      checkCabinetContent(row.data, codes);
      break;
    case 'institution_head': {
      checkHead(row, entry, day);
      checkOfficeReview(row, entry, day);
      break;
    }
    case 'office_fact':
      checkOfficeReview(row, entry, day);
      break;
    case 'matter_candidate':
      if (row.data.hold) codes.add('MATTER_REVIEW_HELD');
      if (!row.data.anchor) codes.add('MATTER_ANCHOR_MISSING');
      else if (!validAnchor(row.data.anchor)) codes.add('MATTER_ANCHOR_INVALID');
      break;
  }
}

function checkCabinetContent(data: M2CabinetRow['data'], codes: Set<Refusal>) {
  if ((!data.parliamentKey && !data.canonicalId) || !data.matchType) codes.add('CABINET_IDENTITY_GAP');
  if (data.canonicalId && (data.parliamentKey || data.matchType !== 'founder')) codes.add('CABINET_IDENTITY_MISMATCH');
}

function checkHead(row: Extract<M2Row, { kind: 'institution_head' }>, entry: RowResult, day: string) {
  const body = INSTITUTION_BODIES.find(b => b.id === row.data.bodyKey);
  if (!body || body.headTitle !== row.data.headTitle) entry.codes.add('OFFICE_REVIEW_INVALID');
  if (body && row.source.url && ![body.host, body.host.slice(4)].includes(new URL(row.source.url).hostname)) {
    entry.codes.add('SOURCE_URL_MISMATCH');
  }
  if (row.data.departureDate && row.data.departureDate <= day) entry.codes.add('TERM_DATES_INVALID');
}

function checkOfficeReview(row: Extract<M2Row, { kind: 'office_fact' | 'institution_head' }>, entry: RowResult, day: string) {
  const { codes } = entry;
  const { verifiedOn, reviewUntil, effectiveDate, departureDate, status } = row.data;
  const reviewedOn = row.kind === 'office_fact' ? row.data.reverifiedOn ?? verifiedOn : verifiedOn;
  if (reviewedOn < verifiedOn || reviewedOn > reviewUntil) codes.add('OFFICE_REVIEW_INVALID');
  else if (day < verifiedOn) codes.add('OFFICE_REVIEW_NOT_STARTED');
  else if (day > reviewUntil) codes.add('OFFICE_REVIEW_EXPIRED');
  entry.officeReviewCurrent = !codes.has('OFFICE_REVIEW_INVALID') && verifiedOn <= day && day <= reviewUntil;
  if (row.founderReview && row.founderReview.reviewedOn !== reviewedOn) codes.add('FOUNDER_REVIEW_DATE_INVALID');
  if (effectiveDate && effectiveDate > verifiedOn) codes.add('TERM_DATES_INVALID');
  const departed = departureDate !== null && departureDate <= verifiedOn;
  if ((status === 'ended') !== departed) codes.add('TERM_DATES_INVALID');
}

type Evidence = z.infer<typeof m2ValidationEvidence>;
type Captures = Map<string, Evidence['captures'][number]>;
type FounderReceipt = Evidence['founderDecisions'][number];
type Decisions = Map<string, FounderReceipt>;

function captureDateChecks(row: M2Row, codes: Set<Refusal>, now: number, directory: string | null) {
  if (row.source.revoked) codes.add('CAPTURE_REVOKED');
  if (row.source.capturedAt) {
    const age = now - Date.parse(row.source.capturedAt);
    if (age < 0) codes.add('CAPTURE_IN_FUTURE');
    if ((directory || row.kind === 'institution_head') && age >= DIRECTORY_MAX_AGE) codes.add('CAPTURE_EXPIRED');
  }
}

function captureChecks(row: M2Row, entry: RowResult, now: number, captures: Captures) {
  const { source } = row;
  const { codes, claimSha256 } = entry;
  const directory = rosterSourceUrl(row.kind);
  if (!source.url) codes.add('SOURCE_URL_MISSING');
  else if (directory && directory !== source.url) codes.add('SOURCE_URL_MISMATCH');
  captureDateChecks(row, codes, now, directory);
  if (!source.url || !source.captureSha256 || !source.capturedAt || !source.locator) {
    codes.add('CAPTURE_MISSING');
    return;
  }
  const capture = captures.get(captureKey(source.url, source.captureSha256, source.capturedAt));
  if (!capture) {
    codes.add('CAPTURE_UNVERIFIED');
    return;
  }
  const officialKind = row.kind === 'matter_candidate' ? 'authoritative_matter_anchor' : 'official_record';
  if (capture.revoked) codes.add('CAPTURE_REVOKED');
  const foundingInstrument = row.kind === 'commission_body' && row.data.proclamationChain
    && capture.kind === 'authoritative_matter_anchor';
  const archivedClaim = row.kind === 'cabinet_entry' && (row.data.matchType === 'founder' || row.data.founderLabel)
    ? cabinetSourceClaim(row) : claimSha256;
  if ((!foundingInstrument && capture.kind !== (directory ? 'directory' : officialKind))
    || !capture.claims.includes(archivedClaim)) {
    codes.add('CAPTURE_CLAIM_MISMATCH');
  }
}

function historicalCaptureChecks(row: M2Row, entry: RowResult, captures: Captures, now: number) {
  if (row.kind === 'roster_departure') {
    const last = row.data.lastPresent;
    const current = row.source.capturedAt;
    if (!current || Date.parse(last.capturedAt) >= Date.parse(current) || last.captureSha256 === row.source.captureSha256) {
      entry.codes.add('DIRECTORY_DEPARTURE_WINDOW_INVALID');
    }
    if (!row.source.url) return;
    const receipt = captures.get(captureKey(row.source.url, last.captureSha256, last.capturedAt));
    if (!receipt || receipt.revoked || receipt.kind !== 'directory' || !receipt.claims.includes(entry.claimSha256)) {
      entry.codes.add('DIRECTORY_PRESENCE_PROOF_MISSING');
    }
    return;
  }
  if (row.kind !== 'commission_body' || !row.data.proclamationChain) return;
  for (const capture of row.data.proclamationChain.captured) {
    const receipt = captures.get(captureKey(capture.url, capture.captureSha256, capture.capturedAt));
    if (!receipt || receipt.revoked || Date.parse(capture.capturedAt) > now
      || !['official_record', 'authoritative_matter_anchor'].includes(receipt.kind)
      || !receipt.claims.includes(entry.claimSha256)) entry.codes.add('PROCLAMATION_PROOF_MISSING');
  }
}

function matchesPersonReceipt(row: M2Row, decision: FounderReceipt, claimSha256: string,
  reviewedOn: string, day: string, snapshotSha256: string | null) {
  const person = decision.personIdentity;
  if (!person) return true;
  if (row.kind !== 'office_fact' && row.kind !== 'institution_head'
    && row.kind !== 'commission_office_holder' && row.kind !== 'commission_participant') return false;
  if (row.kind === 'office_fact' && person.kind !== 'existing_person') return false;
  if (row.kind === 'institution_head' && person.kind === 'roster_member') return false;
  if (person.distinctFrom && (row.kind !== 'institution_head' || person.kind !== 'new_person')) return false;
  if (row.kind !== 'office_fact' && person.reviewedOn !== reviewedOn) return false;
  const { canonicalId, authorityKey } = person.identity;
  const validIdentity = person.kind === 'existing_person' ? !!canonicalId && !authorityKey : !canonicalId && !!authorityKey;
  return validIdentity && person.claimSha256 === claimSha256 && person.canonicalSnapshotSha256 === snapshotSha256
    && person.reviewedOn <= day && publicationValueHash(person.identity) === publicationValueHash(row.data.identity)
    && decision.decisionSha256 === publicationValueHash({ claimSha256, reviewedOn, personIdentity: person });
}

function reviewChecks(row: M2Row, entry: RowResult, day: string, decisions: Decisions, snapshotSha256: string | null) {
  const { source, founderReview } = row;
  const { codes, claimSha256 } = entry;
  if (!founderReview) {
    codes.add('FOUNDER_REVIEW_MISSING');
    return;
  }
  const decision = decisions.get(founderReview.decisionSha256);
  if (!decision || (row.kind === 'institution_head' && decision.batch) || decision.claimSha256 !== claimSha256
    || decision.reviewedOn !== founderReview.reviewedOn
    || !matchesPersonReceipt(row, decision, claimSha256, founderReview.reviewedOn, day, snapshotSha256)
    || ((decision.cabinetIdentity || decision.cabinetLabel) && row.kind !== 'cabinet_entry')) codes.add('FOUNDER_REVIEW_MISMATCH');
  if (founderReview.reviewedOn > day || (source.capturedAt && founderReview.reviewedOn < sastDay(Date.parse(source.capturedAt)))) {
    codes.add('FOUNDER_REVIEW_DATE_INVALID');
  }
}

function recordKey(row: M2Row, owner: string | null, bodyKey: string | null) {
  switch (row.kind) {
    case 'roster_link': return publicationValueHash([row.kind, row.data.identity.authorityKey]);
    case 'roster_departure': return publicationValueHash([row.kind, row.data.authorityKey, row.source.captureSha256]);
    case 'cabinet_entry': return publicationValueHash([row.kind, row.data.parliamentKey ?? row.source.locator, row.data.listedOffice, row.data.portfolio]);
    case 'institution_head': return publicationValueHash([row.kind, row.data.bodyKey]);
    case 'office_fact': return publicationValueHash([row.kind, row.data.identity, row.data.office]);
    case 'commission_office_holder':
    case 'commission_participant':
      return owner && bodyKey ? publicationValueHash([bodyKey, owner, row.kind]) : m2ClaimHash(row);
    case 'matter_candidate': return row.data.anchor ? anchorKey(row.data.anchor) : m2ClaimHash(row);
    case 'correction': return publicationValueHash([row.kind, row.data.target.recordKey]);
    default: return m2ClaimHash(row);
  }
}

type RosterMatch = { row: Extract<M2Row, { kind: 'roster_link' }>; entry: RowResult; key: string };

function usesAdmittedRoster(row: Extract<M2Row, { kind: 'office_fact' }>, canonical: Canonical | null) {
  const { authorityKey, canonicalId } = row.data.identity;
  return !!(canonical && authorityKey && !canonicalId && !canonical.keys.has(authorityKey));
}

function checkRosterReference(authorityKey: string, name: string, entry: RowResult,
  roster: Map<string, RosterMatch[]>, resolved: (string | null)[]) {
  const matches = roster.get(authorityKey) ?? [];
  const match = matches.length === 1 ? matches[0] : null;
  const id = match && resolved[match.entry.index - 1];
  if (!match || !id || match.entry.codes.size) {
    entry.codes.add('CANONICAL_IDENTITY_MISSING');
    return;
  }
  const nameKey = parliamentNameKey(name);
  if (![match.row.data.officialName, match.row.data.rosterName].some(value => parliamentNameKey(value) === nameKey)) {
    entry.codes.add('CANONICAL_CONFLICT');
    return;
  }
  entry.rosterIdentity = { authorityKey, canonicalId: id, rosterClaimSha256: match.entry.claimSha256 };
  return id;
}

function checkDepartureConflicts(rows: M2Row[], entries: RowResult[], roster: Map<string, RosterMatch[]>) {
  for (const [index, row] of rows.entries()) {
    if (row.kind !== 'roster_departure') continue;
    const matches = roster.get(row.data.authorityKey);
    if (!matches?.length) continue;
    entries[index].codes.add('DIRECTORY_STATUS_CONFLICT');
    for (const match of matches) match.entry.codes.add('DIRECTORY_STATUS_CONFLICT');
  }
}

function matchesCabinetTarget(row: M2CabinetRow, decision: M2CabinetIdentityDecision, snapshotSha256: string | null) {
  const { parliamentKey, canonicalId } = row.data;
  if (decision.kind === 'member') return parliamentKey === decision.authorityKey && !canonicalId;
  const id = decision.kind === 'new_person' ? decision.proposedId : decision.entityId;
  return !parliamentKey && canonicalId === id && decision.canonicalSnapshotSha256 === snapshotSha256;
}

function checkCabinetDecision(row: M2CabinetRow, codes: Set<Refusal>, receipt: FounderReceipt | undefined,
  snapshotSha256: string | null) {
  const review = row.founderReview;
  const decision = receipt?.cabinetIdentity;
  if (row.data.matchType !== 'founder' && !decision) return null;
  if (!review || !receipt || !decision || row.data.matchType !== 'founder' || receipt.batch || receipt.cabinetLabel
    || !matchesCabinetTarget(row, decision, snapshotSha256) || !matchesCabinetDecision(row, decision)
    || decision.reviewedOn !== review.reviewedOn || publicationValueHash(decision) !== review.decisionSha256) {
    codes.add('CABINET_IDENTITY_MISMATCH');
    return null;
  }
  return decision;
}

function checkCabinetLabel(row: M2CabinetRow, codes: Set<Refusal>, receipt: FounderReceipt | undefined) {
  const held = cabinetLabelHeld(row.data);
  const label = row.data.founderLabel;
  const decision = receipt?.cabinetLabel;
  if (!label && !decision) {
    if (held) codes.add('CABINET_LABEL_HOLD');
    return;
  }
  const review = row.founderReview;
  if (row.data.hold && label && review && decision && !receipt.batch && !receipt.cabinetIdentity
    && cabinetLabelComplete(label) && label.office === decision.office && label.portfolio === decision.portfolio
    && matchesCabinetDecision(row, decision) && decision.reviewedOn === review.reviewedOn
    && publicationValueHash(decision) === review.decisionSha256) return;
  if (held) codes.add('CABINET_LABEL_HOLD');
  codes.add('CABINET_LABEL_MISMATCH');
}

function cabinetRosterId(row: M2CabinetRow, codes: Set<Refusal>, matches: RosterMatch[], resolved: (string | null)[]) {
  if (matches.length !== 1) {
    codes.add('CABINET_IDENTITY_MISMATCH');
    return null;
  }
  const [match] = matches;
  const name = parliamentNameKey(row.data.name);
  if (row.data.matchType !== 'founder'
    && ![match.row.data.officialName, match.row.data.rosterName].some(value => parliamentNameKey(value) === name)) {
    codes.add('CABINET_IDENTITY_MISMATCH');
  }
  const id = resolved[match.entry.index - 1];
  if (!id || match.entry.codes.size) codes.add('ROSTER_LINK_REFUSED');
  return id;
}

function cabinetCanonicalId(row: M2CabinetRow, codes: Set<Refusal>, canonical: Canonical | null, rosterIds: Set<string>) {
  const id = row.data.canonicalId;
  if (!id) return null;
  const entity = canonical?.ids.get(id);
  if (!entity) codes.add('CANONICAL_IDENTITY_MISSING');
  else if (entity.type !== 'person' || rosterIds.has(id)) codes.add('CANONICAL_CONFLICT');
  return id;
}

function rosterCandidateNames(rows: M2Row[]) {
  return rows.flatMap(row => {
    if (row.kind === 'roster_link' && row.data.identity.authorityKey) return [row.data.officialName, row.data.rosterName];
    return row.kind === 'roster_departure' ? [row.data.officialName] : [];
  }).map(normalizeEntityName);
}

function checkNewCabinetPerson(row: M2CabinetRow, codes: Set<Refusal>, canonical: Canonical | null,
  rosterIds: Set<string>, rosterNames: string[]) {
  const id = row.data.canonicalId!;
  const name = normalizeEntityName(row.data.name);
  if (id !== proposeCabinetPersonId(row.source.locator)) codes.add('CABINET_NEW_PERSON_ID_MISMATCH');
  if (!canonical) codes.add('CANONICAL_SNAPSHOT_MISSING');
  if (canonical?.ids.has(id) || rosterIds.has(id)) codes.add('CANONICAL_CONFLICT');
  if (canonical?.personNames.some(candidate => m2PersonNameCandidate(name, candidate))) {
    codes.add('CANONICAL_NAME_CANDIDATE');
  }
  if (!name || rosterNames.some(candidate => m2PersonNameCandidate(name, candidate))) codes.add('CABINET_NEW_PERSON_CANDIDATE');
  return id;
}

function checkCabinetReferences(rows: M2Row[], entries: RowResult[], roster: Map<string, RosterMatch[]>,
  resolved: (string | null)[], options: Parameters<typeof initialRowChecks>[2]) {
  const { canonical, decisions, reuse } = options;
  const rosterIds = new Set([...roster.values()].flat().flatMap(({ entry }) => {
    const id = resolved[entry.index - 1];
    return !entry.codes.size && id ? [id] : [];
  }));
  const rosterNames = rosterCandidateNames(rows);
  const candidates = rows.flatMap((row, index) => {
    if (row.kind !== 'cabinet_entry') return [];
    const entry = entries[index];
    const { codes } = entry;
    const receipt = row.founderReview ? decisions.get(row.founderReview.decisionSha256) : undefined;
    const decision = checkCabinetDecision(row, codes, receipt, reuse.snapshotSha256);
    checkCabinetLabel(row, codes, receipt);
    const authorityKey = row.data.parliamentKey;
    const createPerson = decision?.kind === 'new_person';
    let canonicalId;
    if (createPerson) canonicalId = checkNewCabinetPerson(row, codes, canonical, rosterIds, rosterNames);
    else if (authorityKey) canonicalId = cabinetRosterId(row, codes, roster.get(authorityKey) ?? [], resolved);
    else canonicalId = cabinetCanonicalId(row, codes, canonical, rosterIds);
    return [{ entry, profile: row.source.locator, authorityKey, canonicalId, createPerson,
      newName: createPerson ? normalizeEntityName(row.data.name) : null }];
  });
  for (const field of ['profile', 'authorityKey', 'canonicalId', 'newName'] as const) {
    const linked = candidates.filter(candidate => candidate[field] !== null);
    const groupsByIdentity = groups(linked, candidate => candidate[field]!);
    for (const matches of groupsByIdentity.values()) {
      if (matches.length > 1) for (const { entry } of matches) entry.codes.add('CABINET_IDENTITY_DUPLICATE');
    }
  }
  for (const { entry, authorityKey, canonicalId, createPerson } of candidates) {
    if (entry.codes.size || !canonicalId) continue;
    entry.cabinetIdentity = { authorityKey, canonicalId, ...(createPerson ? { createPerson: true } : {}) };
  }
}

function checkReplacement(row: Extract<M2Row, { kind: 'correction' }>, codes: Set<Refusal>,
  claims: Map<string, RowResult>, keys: string[]) {
  if (row.data.action !== 'supersede') return;
  const replacement = claims.get(row.data.replacementClaimSha256);
  if (!replacement || replacement.codes.size || replacement.kind === 'correction'
    || keys[replacement.index - 1] !== row.data.target.recordKey) codes.add('CORRECTION_REPLACEMENT_REFUSED');
}

function checkVersions(rows: M2Row[], entries: RowResult[], canonical: Canonical | null) {
  const matchingVersion = (ref: { recordKey: string; versionSha256: string }) =>
    canonical?.versions.get(ref.recordKey)?.versionSha256 === ref.versionSha256;
  for (const [index, row] of rows.entries()) {
    const { codes } = entries[index];
    if (row.dependencies.some(ref => !matchingVersion(ref))
      || new Set(row.dependencies.map(ref => ref.recordKey)).size !== row.dependencies.length) codes.add('DEPENDENCY_MISMATCH');
    if (row.kind === 'institution_head') {
      const key = recordKey(row, null, null);
      const prior = canonical?.versions.get(key);
      if (prior && prior.versionSha256 !== entries[index].claimSha256 && !rows.some(r => r.kind === 'correction'
        && r.data.action === 'supersede' && r.data.target.recordKey === key && matchingVersion(r.data.target)
        && r.data.replacementClaimSha256 === entries[index].claimSha256)) codes.add('HEAD_SUPERSESSION_REQUIRED');
    }
    if (row.kind === 'correction' && !matchingVersion(row.data.target)) codes.add('CORRECTION_TARGET_CHANGED');
  }
}

function resolveCommissionRole(row: CommissionRole, entry: RowResult, bodyKey: string | null | undefined,
  roster: Map<string, RosterMatch[]>, resolved: (string | null)[], options: Parameters<typeof initialRowChecks>[2]) {
  const decision = row.founderReview && options.decisions.get(row.founderReview.decisionSha256)?.personIdentity;
  if (!decision) return;
  const authority = row.data.identity.authorityKey;
  if (decision.kind === 'new_person' && bodyKey && authority !== commissionPersonAuthorityKey(bodyKey, row.data.name)) {
    entry.codes.add('FOUNDER_REVIEW_MISMATCH');
  }
  if (decision.kind === 'roster_member' && authority && !options.canonical?.keys.has(authority)) {
    resolved[entry.index - 1] = checkRosterReference(authority, row.data.name, entry, roster, resolved) ?? null;
  }
}

function checkReferences(rows: M2Row[], entries: RowResult[], resolved: (string | null)[],
  options: Parameters<typeof initialRowChecks>[2]) {
  const { canonical } = options;
  checkVersions(rows, entries, canonical);
  const roster = groups(rows.flatMap((row, index) => row.kind === 'roster_link' && row.data.identity.authorityKey
    ? [{ row, entry: entries[index], key: row.data.identity.authorityKey }] : []), item => item.key);
  checkDepartureConflicts(rows, entries, roster);
  checkCabinetReferences(rows, entries, roster, resolved, options);
  const commissionBodies = new Map(rows.flatMap((row, index) =>
    row.kind === 'commission_body' && !entries[index].codes.size && resolved[index]
      ? [[resolved[index]!, row.data.identity.authorityKey] as const] : []));
  const keys = rows.map((row, index) => {
    const entry = entries[index];
    const bodyKey = 'body' in row.data && row.data.body ? commissionBodies.get(row.data.body) : undefined;
    if ('body' in row.data && (!row.data.body || !commissionBodies.has(row.data.body))) entry.codes.add('COMMISSION_BODY_UNRESOLVED');
    if (row.kind === 'office_fact' && usesAdmittedRoster(row, canonical) && row.data.identity.authorityKey) {
      checkRosterReference(row.data.identity.authorityKey, row.data.personName, entry, roster, resolved);
    }
    if (row.kind === 'commission_office_holder' || row.kind === 'commission_participant') {
      if (!bodyKey) entry.codes.add('COMMISSION_BODY_UNRESOLVED');
      resolveCommissionRole(row, entry, bodyKey, roster, resolved, options);
    }
    return recordKey(row, resolved[index], bodyKey ?? null);
  });
  markDuplicateClaims(groups(entries, entry => keys[entry.index - 1]), 'DUPLICATE_RECORD');
  const claims = new Map(entries.map(entry => [entry.claimSha256, entry]));
  for (const [index, row] of rows.entries()) {
    if (row.kind === 'correction') checkReplacement(row, entries[index].codes, claims, keys);
  }
}

const sastDay = (time: number) => new Date(time + 7_200_000).toISOString().slice(0, 10);

function packageInput(value: unknown, expectedHash: string) {
  const parsed = m2EnvelopeSchema.safeParse(value);
  if (!parsed.success) return { error: 'PACKAGE_SCHEMA_INVALID' } as const;
  const { packageSha256, payload } = parsed.data;
  try {
    if (packageSha256 !== expectedHash || publicationValueHash(payload) !== packageSha256) {
      return { error: 'PACKAGE_HASH_MISMATCH' } as const;
    }
  } catch {
    return { error: 'PACKAGE_SCHEMA_INVALID' } as const;
  }
  const legacy = z.object({ version: z.literal('m2-reviewed-package-v1') }).safeParse(payload).success;
  if (!legacy && !m2StrictEnvelopeSchema.safeParse(value).success) return { error: 'PACKAGE_SCHEMA_INVALID' } as const;
  const candidate = m2PayloadSchema.safeParse(legacy ? adaptM2Rehearsal(payload) : payload);
  if (!candidate.success) return { error: 'PACKAGE_SCHEMA_INVALID' } as const;
  return { packageSha256, legacy, ...candidate.data };
}

function evidenceInput(value: unknown, legacy: boolean, expectedCanonicalSha256: string | null) {
  const evidence = m2ValidationEvidence.safeParse(value ?? { canonical: null, captures: [], founderDecisions: [] });
  if (!evidence.success) return { error: 'EVIDENCE_SCHEMA_INVALID' } as const;
  const snapshot = evidence.data.canonical;
  if (!legacy && snapshot && publicationValueHash(snapshot) !== expectedCanonicalSha256) {
    return { error: 'CANONICAL_SNAPSHOT_HASH_MISMATCH' } as const;
  }
  const canonical = !legacy && snapshot ? indexCanonical(snapshot) : null;
  if (!legacy && snapshot && !canonical) return { error: 'CANONICAL_SNAPSHOT_INVALID' } as const;
  const captures = uniqueIndex(evidence.data.captures, receipt => captureKey(receipt.url, receipt.captureSha256, receipt.capturedAt));
  const decisions = uniqueIndex(evidence.data.founderDecisions, decision => decision.decisionSha256);
  const reuseRows = evidence.data.identityReuse ?? [];
  const reuseDecisions = uniqueIndex(reuseRows, row => row.claimSha256);
  if (!captures || !decisions || !reuseDecisions || !uniqueIndex(reuseRows, row => row.authorityKey)
    || !uniqueIndex(reuseRows, row => row.entityId)) return { error: 'DUPLICATE_EVIDENCE_RECEIPT' } as const;
  return { canonical, captures, decisions, reuse: { decisions: reuseDecisions, snapshotSha256: expectedCanonicalSha256 } };
}

function initialRowChecks(row: M2Row, entry: RowResult, options: {
  legacy: boolean; now: number; day: string; captures: Captures; decisions: Decisions; canonical: Canonical | null; reuse: IdentityReuse;
}) {
  const { legacy, now, day, captures, decisions, canonical } = options;
  if (legacy) entry.codes.add('LEGACY_AUDIT_ONLY');
  if (row.kind === 'review_only') entry.codes.add('REVIEW_ONLY_ROW');
  contentChecks(row, entry, day);
  if (row.kind === 'review_only' || row.kind === 'roster_gap') return null;
  captureChecks(row, entry, now, captures);
  historicalCaptureChecks(row, entry, captures, now);
  reviewChecks(row, entry, day, decisions, options.reuse.snapshotSha256);
  const decision = row.founderReview ? decisions.get(row.founderReview.decisionSha256) : undefined;
  return identityRow(row, entry, canonical, options.reuse, day, decision);
}

function markDuplicateClaims(items: Map<string, RowResult[]>, code: Refusal) {
  for (const claims of items.values()) {
    if (claims.length < 2) continue;
    for (const entry of claims) entry.codes.add(code);
  }
}

function evaluateRows(rows: M2Row[], options: Parameters<typeof initialRowChecks>[2]) {
  const entries: RowResult[] = rows.map((row, i) => ({ kind: row.kind, index: i + 1, claimSha256: m2ClaimHash(row), codes: new Set() }));
  const nonRoles = entries.filter(entry => entry.kind !== 'commission_office_holder' && entry.kind !== 'commission_participant');
  markDuplicateClaims(groups(nonRoles, entry => recordKey(rows[entry.index - 1], null, null)), 'DUPLICATE_RECORD');
  const resolved = rows.map((row, index) => initialRowChecks(row, entries[index], options));
  const roster = entries.filter(entry => entry.kind === 'roster_link');
  const rosterById = groups(roster.filter(entry => resolved[entry.index - 1] !== null), entry => resolved[entry.index - 1]!);
  markDuplicateClaims(rosterById, 'DUPLICATE_CANONICAL_CLAIM');

  const proposals = [...rosterById].flatMap(([id, matches]) => options.canonical?.ids.has(id) ? [] : matches);
  const proposalsByName = groups(proposals, entry => {
    const row = rows[entry.index - 1] as Extract<M2Row, { kind: 'roster_link' }>;
    return normalizeEntityName(row.data.officialName);
  });
  markDuplicateClaims(proposalsByName, 'CANONICAL_CONFLICT');
  checkReferences(rows, entries, resolved, options);
  return entries;
}

function summarizeRows(entries: RowResult[]) {
  const byKind: Record<string, { passed: number; refused: number }> = {};
  const byCode: Record<string, number> = {};
  let passed = 0;
  const outcomes = entries.map(entry => {
    const codes = [...entry.codes].sort();
    const counts = byKind[entry.kind] ??= { passed: 0, refused: 0 };
    for (const code of codes) byCode[code] = (byCode[code] ?? 0) + 1;
    if (codes.length) counts.refused++;
    else { counts.passed++; passed++; }
    return { ...entry, codes, verdict: codes.length ? 'refused' : 'pass' };
  });
  return { verdict: passed === entries.length ? 'pass' : 'refused', passed, refused: entries.length - passed,
    byKind, byCode, rows: outcomes };
}

/** Validate only local, independently pinned inputs. A passing row is an offline result. */
export function validateM2Publication(value: unknown, options: { expectedPackageSha256: string; checkedAt: string; evidence?: unknown }) {
  if (!m2Timestamp.safeParse(options.checkedAt).success) return result('VALIDATION_TIME_INVALID');
  const input = packageInput(value, options.expectedPackageSha256);
  if (input.error) return result(input.error);
  const { packageSha256, legacy, rows, canonicalSnapshotSha256 } = input;
  const evidence = evidenceInput(options.evidence, legacy, canonicalSnapshotSha256);
  if (evidence.error) return result(evidence.error);
  const now = Date.parse(options.checkedAt);
  const entries = evaluateRows(rows, { ...evidence, legacy, now, day: sastDay(now) });
  return { code: null, checkedAt: options.checkedAt, packageSha256, legacy,
    canonicalStateCompared: evidence.canonical !== null, ...summarizeRows(entries) };
}
