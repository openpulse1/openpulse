/**
 * General entity source-verification foundation.
 *
 * Supports political parties, companies, institutions and geographic authorities
 * through explicit source policies. An organisation's identity does not
 * establish its ownership, affiliation, jurisdiction or historical officeholders.
 *
 * Contracts:
 * - Retained source bytes (SHA256), retrieval timestamp, source URL.
 * - Explicit authority namespace and identity identifier.
 * - Exact supporting passages and spans.
 * - Claims must be re-extractable from retained source.
 * - A caller-supplied "verified" flag, source URL alone or arbitrary JSON
 *   assertion does not confer verification.
 * - Aliases require explicit source evidence.
 * - Distinct authority IDs remain distinct despite identical names.
 * - Geography carries a separate geographic identifier and boundary/version context.
 */

import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { readFileSync, writeFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

// ── Reuse shared infrastructure from discovery without modifying it ────
// We replicate sha256 / stableJson locally so this module stays self-contained
// and does not depend on discovery.ts for identity verification.

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const entries = Object.keys(obj).sort().map(k => JSON.stringify(k) + ':' + stableJson(obj[k]));
    return '{' + entries.join(',') + '}';
  }
  const result = JSON.stringify(value);
  if (result === undefined) throw new Error('NON_JSON_VALUE');
  return result;
}

const normalize = (value: string): string =>
  value.normalize('NFKC').replace(/\s+/gu, ' ').trim().toLowerCase();

// ── Entity categories ──────────────────────────────────────────────────

export const GENERAL_ENTITY_CATEGORIES = [
  'political_party',
  'company',
  'institution',
  'geography',
] as const;
export type GeneralEntityCategory = typeof GENERAL_ENTITY_CATEGORIES[number];

// ── Claim types ────────────────────────────────────────────────────────

const claimKindSchema = z.enum([
  'official_name',
  'alias',
  'category',
  'registration_number',
  'geographic_identifier',
  'boundary_version',
  'parent_organization',
]);
type ClaimKind = z.infer<typeof claimKindSchema>;

// ── Source capture ─────────────────────────────────────────────────────

const sourcePolicySchema = z.object({
  /** Stable namespace key, e.g. 'za-iec', 'za-cipc', 'za-mdb' */
  namespace: z.string().min(2).max(64),
  /** Human-readable authority name */
  authorityName: z.string().min(1).max(256),
  /** Allowed entity categories for this authority */
  categories: z.array(z.enum(GENERAL_ENTITY_CATEGORIES)).min(1),
  /** Accepted source origin patterns */
  sourceUrlPattern: z.string().min(1),
  /** Maximum retained source bytes */
  maxSourceBytes: z.number().int().positive().max(5_000_000),
  /** Maximum age of source evidence in days */
  maxAgeDays: z.number().int().positive().max(365),
}).strict();

export type SourcePolicy = z.infer<typeof sourcePolicySchema>;

const sourceCaptureSchema = z.object({
  /** Policy namespace this capture adheres to */
  namespace: z.string().min(2).max(64),
  /** Exact source URL retrieved */
  sourceUrl: z.string().url(),
  /** SHA256 of retained source bytes */
  sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
  /** ISO 8601 retrieval timestamp */
  retrievedAt: z.string().datetime({ offset: true }),
  /** HTTP status code at retrieval */
  httpStatus: z.number().int().min(100).max(599),
  /** Content-Type header at retrieval */
  contentType: z.string().min(1).max(256),
  /** Size of retained source in bytes */
  byteCount: z.number().int().nonnegative().max(5_000_000),
  /** Retained source bytes (decoded from UTF-8) */
  sourceText: z.string().max(5_000_000),
}).strict();

export type SourceCapture = z.infer<typeof sourceCaptureSchema>;

// ── Entity claim with exact span evidence ──────────────────────────────

const entityClaimSchema = z.object({
  kind: claimKindSchema,
  value: z.string().min(1).max(512),
  span: z.object({
    start: z.number().int().nonnegative(),
    end: z.number().int().positive(),
    text: z.string().min(1),
  }).strict(),
  basis: z.enum(['explicit', 'derived']),
}).strict();

export type EntityClaim = z.infer<typeof entityClaimSchema>;

// ── Extracted identity ─────────────────────────────────────────────────

const extractedIdentitySchema = z.object({
  /** sha256(stableJson([namespace, authorityId])) */
  identityKey: z.string().regex(/^[a-f0-9]{64}$/),
  namespace: z.string().min(2).max(64),
  /** Authority-scoped unique identifier (URL, registration number, geographic code) */
  authorityId: z.string().min(1).max(2048),
  /** Official full name */
  name: z.string().min(1).max(256),
  /** Explicit source-evidenced aliases */
  aliases: z.array(z.string().min(1).max(256)),
  category: z.enum(GENERAL_ENTITY_CATEGORIES),
  /** Optional: registration number for companies, geographic code for areas */
  externalId: z.string().max(256).nullable(),
  /** Geographic entities carry versioned boundary context */
  geographicVersion: z.string().max(256).nullable(),
  /** Claims extracted from source bytes */
  claims: z.array(entityClaimSchema).min(1),
  sourceUrl: z.string().url(),
  sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
  sourceText: z.string().max(5_000_000),
  observedAt: z.string().datetime({ offset: true }),
  expiresAt: z.string().datetime({ offset: true }),
}).strict();

export type ExtractedIdentity = z.infer<typeof extractedIdentitySchema>;

// ── Disposition ────────────────────────────────────────────────────────

export const DISPOSITIONS = [
  'supported',
  'ambiguous',
  'unsupported',
  'expired',
  'missing_evidence',
] as const;
export type Disposition = typeof DISPOSITIONS[number];

const entrySchema = z.object({
  identityKey: z.string().regex(/^[a-f0-9]{64}$/),
  namespace: z.string().min(2).max(64),
  authorityId: z.string().min(1).max(2048),
  name: z.string().min(1).max(256),
  category: z.enum(GENERAL_ENTITY_CATEGORIES),
  disposition: z.enum(DISPOSITIONS),
  reason: z.string().min(1).max(1000),
  identity: extractedIdentitySchema.nullable(),
  conflicts: z.array(z.string().regex(/^[a-f0-9]{64}$/)),
}).strict();

export type GeneralEntityEntry = z.infer<typeof entrySchema>;

// ── Package ────────────────────────────────────────────────────────────

const generalEntityPackageSchema = z.object({
  package_version: z.literal('general-entity-evidence-v1'),
  prepared_at: z.string().datetime({ offset: true }),
  implementation_sha256: z.string().regex(/^[a-f0-9]{64}$/),
  publicationEligible: z.literal(false),
  sources: z.array(sourceCaptureSchema).max(200),
  entries: z.array(entrySchema).max(2000),
  coverage: z.object({
    total: z.number().int().nonnegative(),
    supported: z.number().int().nonnegative(),
    ambiguous: z.number().int().nonnegative(),
    unsupported: z.number().int().nonnegative(),
    expired: z.number().int().nonnegative(),
    missing_evidence: z.number().int().nonnegative(),
  }).strict(),
}).strict();

export type GeneralEntityPackage = z.infer<typeof generalEntityPackageSchema>;

// ── Identity key construction ──────────────────────────────────────────

export function entityIdentityKey(namespace: string, authorityId: string): string {
  return sha256(stableJson([namespace, authorityId]));
}

// ── Source validation ──────────────────────────────────────────────────

/** Validate a source capture against its policy and retained bytes. */
export function validateSourceCapture(
  capture: SourceCapture,
  policy: SourcePolicy,
  retainedBytes: Buffer,
  now = Date.now(),
): string | null {
  if (!Number.isFinite(now)) return 'invalid_clock';

  // Check namespace match
  if (capture.namespace !== policy.namespace) return 'namespace_mismatch';

  // Check URL matches policy pattern
  try {
    const url = new URL(capture.sourceUrl);
    if (url.protocol !== 'https:') return 'source_url_not_approved';
    if (url.username || url.password) return 'source_url_not_approved';
    const urlPattern = new RegExp(policy.sourceUrlPattern);
    if (!urlPattern.test(capture.sourceUrl)) return 'source_url_not_approved';
  } catch {
    return 'invalid_source_url';
  }

  // Check byte integrity
  if (retainedBytes.length !== capture.byteCount) return 'byte_count_mismatch';
  if (sha256(retainedBytes) !== capture.sourceSha256) return 'source_hash_mismatch';
  if (capture.sourceText !== retainedBytes.toString('utf8')) return 'source_text_mismatch';
  if (capture.byteCount > policy.maxSourceBytes) return 'source_too_large';

  // Check freshness
  const retrieved = Date.parse(capture.retrievedAt);
  if (!Number.isFinite(retrieved)) return 'invalid_retrieval_date';
  if (retrieved > now) return 'future_retrieval_date';
  const expiry = retrieved + policy.maxAgeDays * 86_400_000;
  if (now >= expiry) return 'source_expired';

  // Check HTTP status
  if (capture.httpStatus < 200 || capture.httpStatus >= 300) return 'source_fetch_failed';

  return null;
}

// ── Claim extraction interface ─────────────────────────────────────────

/** Source-specific claim extractor. Each policy namespace has its own parser. */
export type ClaimExtractor = (
  sourceText: string,
  sourceUrl: string,
  policy: SourcePolicy,
) => EntityClaim[];

// ── Identity extraction ────────────────────────────────────────────────

function extractIdentity(
  capture: SourceCapture,
  policy: SourcePolicy,
  extractor: ClaimExtractor,
): ExtractedIdentity | null {
  const claims = z.array(entityClaimSchema).max(100).parse(extractor(capture.sourceText, capture.sourceUrl, policy));
  if (!claims.length) return null;

  const nameClaim = claims.find(c => c.kind === 'official_name');
  if (!nameClaim) return null;

  const categoryClaim = claims.find(c => c.kind === 'category');
  const category = categoryClaim?.value as GeneralEntityCategory;
  if (!category || !GENERAL_ENTITY_CATEGORIES.includes(category)) return null;
  if (!policy.categories.includes(category)) return null;

  const aliasClaims = claims.filter(c => c.kind === 'alias').map(c => c.value);
  const regClaim = claims.find(c => c.kind === 'registration_number');
  const geoClaim = claims.find(c => c.kind === 'geographic_identifier');
  const boundary = claims.find(c => c.kind === 'boundary_version');
  for (const kind of ['official_name', 'category', 'registration_number', 'geographic_identifier', 'boundary_version']) {
    if (new Set(claims.filter(c => c.kind === kind).map(c => c.value)).size > 1) return null;
  }

  // Validate all claim spans against retained source text.
  // For explicit claims the span text must match the claimed value verbatim.
  // For derived claims (category, etc.) the span is the supporting evidence.
  for (const claim of claims) {
    const chars = Array.from(capture.sourceText);
    if (claim.span.start < 0 || claim.span.end > chars.length ||
        claim.span.start >= claim.span.end ||
        chars.slice(claim.span.start, claim.span.end).join('') !== claim.span.text) return null;
    if ((claim.basis === 'explicit' || claim.kind !== 'category') && claim.span.text !== claim.value) return null;
  }

  // Geographic entities require a geographic identifier
  if (category === 'geography' && (!geoClaim || !boundary)) return null;
  if (['company', 'political_party'].includes(category) && !regClaim) return null;

  // Derive authority ID from source URL or registration number
  const authorityId = regClaim?.value ?? geoClaim?.value ?? capture.sourceUrl;
  const identityKey = entityIdentityKey(capture.namespace, authorityId);

  const retrieved = Date.parse(capture.retrievedAt);
  const expiresAt = new Date(retrieved + policy.maxAgeDays * 86_400_000).toISOString();

  return {
    identityKey,
    namespace: capture.namespace,
    authorityId,
    name: nameClaim.value,
    aliases: aliasClaims,
    category,
    externalId: regClaim?.value ?? geoClaim?.value ?? null,
    geographicVersion: boundary?.value ?? null,
    claims,
    sourceUrl: capture.sourceUrl,
    sourceSha256: capture.sourceSha256,
    sourceText: capture.sourceText,
    observedAt: capture.retrievedAt,
    expiresAt,
  };
}

// ── Package preparation ────────────────────────────────────────────────

export interface PrepareOptions {
  /** Source captures with retained source file paths */
  inputs: Array<{ capture: SourceCapture; retainedPath: string }>;
  /** Source policies keyed by namespace */
  policies: Record<string, SourcePolicy>;
  /** Claim extractors keyed by namespace */
  extractors: Record<string, ClaimExtractor>;
  /** Current clock for expiry checks */
  now?: number;
}

export function prepareGeneralEntityEvidence(options: PrepareOptions): {
  package: GeneralEntityPackage;
  sources: Array<{ capture: SourceCapture; bytes: Buffer }>;
} {
  const now = options.now ?? Date.now();
  if (!Number.isFinite(now)) throw new Error('INVALID_CLOCK');

  // Implementation hash for reproducibility
  if (options.inputs.length > 200) throw new Error('TOO_MANY_SOURCES');
  const implHash = sha256(readFileSync(fileURLToPath(import.meta.url)));

  const entries: GeneralEntityEntry[] = [];
  const processedSources: Array<{ capture: SourceCapture; bytes: Buffer }> = [];
  let retainedTotal = 0;
  const seenKeys = new Map<string, number>(); // identityKey → entry index

  for (const input of options.inputs) {
    const capture = sourceCaptureSchema.parse(input.capture);
    const retainedPath = input.retainedPath;
    const rawPolicy = options.policies[capture.namespace];
    const policy = rawPolicy ? sourcePolicySchema.parse(rawPolicy) : undefined;
    if (!policy) {
      entries.push({
        identityKey: entityIdentityKey(capture.namespace, capture.sourceUrl),
        namespace: capture.namespace,
        authorityId: capture.sourceUrl,
        name: '(unknown)',
        category: 'institution',
        disposition: 'unsupported',
        reason: `no_policy_for_namespace:${capture.namespace}`,
        identity: null,
        conflicts: [],
      });
      continue;
    }

    retainedTotal += statSync(retainedPath).size;
    if (retainedTotal > 16000000) throw new Error('PACKAGE_TOO_LARGE');
    if (statSync(retainedPath).size > policy.maxSourceBytes) throw new Error('SOURCE_TOO_LARGE');
    const retainedBytes = readFileSync(retainedPath);
    const captureError = validateSourceCapture(capture, policy, retainedBytes, now);
    if (captureError) {
      entries.push({
        identityKey: entityIdentityKey(capture.namespace, capture.sourceUrl),
        namespace: capture.namespace,
        authorityId: capture.sourceUrl,
        name: '(invalid capture)',
        category: policy.categories[0],
        disposition: captureError === 'source_expired' ? 'expired' : 'missing_evidence',
        reason: captureError,
        identity: null,
        conflicts: [],
      });
      continue;
    }

    processedSources.push({ capture, bytes: retainedBytes });

    const extractor = options.extractors[capture.namespace];
    if (!extractor) {
      entries.push({
        identityKey: entityIdentityKey(capture.namespace, capture.sourceUrl),
        namespace: capture.namespace,
        authorityId: capture.sourceUrl,
        name: '(no extractor)',
        category: policy.categories[0],
        disposition: 'unsupported',
        reason: `no_extractor_for_namespace:${capture.namespace}`,
        identity: null,
        conflicts: [],
      });
      continue;
    }

    const identity = extractIdentity(capture, policy, extractor);
    if (!identity) {
      entries.push({
        identityKey: entityIdentityKey(capture.namespace, capture.sourceUrl),
        namespace: capture.namespace,
        authorityId: capture.sourceUrl,
        name: '(extraction failed)',
        category: policy.categories[0],
        disposition: 'missing_evidence',
        reason: 'claim_extraction_failed',
        identity: null,
        conflicts: [],
      });
      continue;
    }

    // Check for duplicate identity keys within this package
    const prev = seenKeys.get(identity.identityKey);
    if (prev !== undefined) {
      const prevEntry = entries[prev];
      if (stableJson(prevEntry.identity) === stableJson(identity)) continue;
      // Both entries become ambiguous (same key, different sources)
      entries.push({
        ...prevEntry, identity, name: identity.name, category: identity.category,
        disposition: 'ambiguous',
        reason: 'duplicate_authority_identity',
        conflicts: [identity.identityKey],
      });
      entries[prev] = {
        ...prevEntry,
        disposition: 'ambiguous',
        reason: 'duplicate_authority_identity',
        conflicts: [identity.identityKey],
      };
      continue;
    }

    // Check for name collisions with different keys
    const nameCollision = entries.findIndex(
      e => normalize(e.name) === normalize(identity.name) && e.identityKey !== identity.identityKey,
    );
    const conflicts = nameCollision >= 0 ? [entries[nameCollision].identityKey] : [];
    if (nameCollision >= 0) {
      entries[nameCollision].disposition = 'ambiguous';
      entries[nameCollision].reason = 'same_name_different_authority';
      entries[nameCollision].conflicts.push(identity.identityKey);
    }

    seenKeys.set(identity.identityKey, entries.length);
    entries.push({
      identityKey: identity.identityKey,
      namespace: identity.namespace,
      authorityId: identity.authorityId,
      name: identity.name,
      category: identity.category,
      disposition: conflicts.length ? 'ambiguous' : 'supported',
      reason: conflicts.length ? 'same_name_different_authority' : 'source_verified_identity',
      identity,
      conflicts,
    });
  }

  const coverage = {
    total: entries.length,
    supported: entries.filter(e => e.disposition === 'supported').length,
    ambiguous: entries.filter(e => e.disposition === 'ambiguous').length,
    unsupported: entries.filter(e => e.disposition === 'unsupported').length,
    expired: entries.filter(e => e.disposition === 'expired').length,
    missing_evidence: entries.filter(e => e.disposition === 'missing_evidence').length,
  };

  const pkg: GeneralEntityPackage = {
    publicationEligible: false,
    package_version: 'general-entity-evidence-v1',
    prepared_at: new Date(now).toISOString(),
    implementation_sha256: implHash,
    sources: processedSources.map(s => s.capture),
    entries,
    coverage,
  };

  return { package: pkg, sources: processedSources };
}

// ── Serialization ──────────────────────────────────────────────────────

export function writeGeneralEntityPackage(
  pkg: GeneralEntityPackage,
  outputDir: string,
): { packagePath: string; sourcesDir: string } {
  if (!existsSync(outputDir)) mkdirSync(outputDir, { recursive: true });

  const packagePath = join(outputDir, 'general-entity-package.json');
  if (existsSync(packagePath)) throw new Error('OUTPUT_EXISTS');
  writeFileSync(packagePath, stableJson(pkg) + '\n');

  const sourcesDir = join(outputDir, 'sources');
  mkdirSync(sourcesDir, { recursive: true });
  for (let i = 0; i < pkg.sources.length; i++) {
    const source = pkg.sources[i];
    const sourcePath = join(sourcesDir, `${sha256(source.sourceSha256).slice(0, 12)}.json`);
    writeFileSync(sourcePath, stableJson(source) + '\n');
  }

  return { packagePath, sourcesDir };
}

// ── Verification ───────────────────────────────────────────────────────

export interface VerifyOptions {
  packagePath: string;
  /** Original input captures with retained file paths */
  inputs: Array<{ capture: SourceCapture; retainedPath: string }>;
  policies: Record<string, SourcePolicy>;
  extractors: Record<string, ClaimExtractor>;
  now?: number;
}

export interface VerifyResult {
  valid: boolean;
  errors: string[];
  storedPackage?: GeneralEntityPackage;
  rebuiltPackage?: GeneralEntityPackage;
}

export function verifyGeneralEntityEvidence(options: VerifyOptions): VerifyResult {
  const errors: string[] = [];
  const now = options.now ?? Date.now();

  // Read stored package
  let storedRaw: string;
  try {
    storedRaw = readFileSync(options.packagePath, 'utf8');
  } catch (e) {
    return { valid: false, errors: [`cannot_read_package:${(e as Error).message}`] };
  }

  let stored: GeneralEntityPackage;
  try {
    stored = generalEntityPackageSchema.parse(JSON.parse(storedRaw));
  } catch (e) {
    return { valid: false, errors: [`stored_package_parse_error:${(e as Error).message}`] };
  }

  // Rebuild from inputs
  let rebuilt: GeneralEntityPackage;
  try {
    rebuilt = prepareGeneralEntityEvidence({ inputs: options.inputs, policies: options.policies, extractors: options.extractors, now }).package;
  } catch (e) {
    errors.push(`rebuild_error:${(e as Error).message}`);
    return { valid: false, errors, storedPackage: stored };
  }

  // Check structural equality (allows timestamp drift in prepared_at)
  const storedMinusTimestamp = { ...stored, prepared_at: '' };
  const rebuiltMinusTimestamp = { ...rebuilt, prepared_at: '' };

  if (stableJson(storedMinusTimestamp) !== stableJson(rebuiltMinusTimestamp)) {
    // Detailed diff
    if (stored.sources.length !== rebuilt.sources.length) {
      errors.push(`source_count_mismatch:stored=${stored.sources.length},rebuilt=${rebuilt.sources.length}`);
    }
    if (stored.entries.length !== rebuilt.entries.length) {
      errors.push(`entry_count_mismatch:stored=${stored.entries.length},rebuilt=${rebuilt.entries.length}`);
    }
    for (let i = 0; i < Math.min(stored.entries.length, rebuilt.entries.length); i++) {
      if (stableJson(stored.entries[i]) !== stableJson(rebuilt.entries[i])) {
        errors.push(`entry_mismatch_index:${i}`);
      }
    }
    if (stableJson(stored.coverage) !== stableJson(rebuilt.coverage)) {
      errors.push('coverage_mismatch');
    }
    if (errors.length === 0) errors.push('package_content_mismatch');
  }

  return {
    valid: errors.length === 0,
    errors,
    storedPackage: stored,
    rebuiltPackage: rebuilt,
  };
}

// ── Summary ────────────────────────────────────────────────────────────

export function summarizeGeneralEntityPackage(pkg: GeneralEntityPackage): string {
  const lines: string[] = [
    `Package version: ${pkg.package_version}`,
    `Prepared at: ${pkg.prepared_at}`,
    `Implementation: ${pkg.implementation_sha256.slice(0, 16)}...`,
    '',
    `Sources: ${pkg.sources.length}`,
    `Entries: ${pkg.entries.length}`,
    '',
    'Dispositions:',
    `  supported: ${pkg.coverage.supported}`,
    `  ambiguous: ${pkg.coverage.ambiguous}`,
    `  unsupported: ${pkg.coverage.unsupported}`,
    `  expired: ${pkg.coverage.expired}`,
    `  missing_evidence: ${pkg.coverage.missing_evidence}`,
    '',
    'By category:',
  ];

  const byCategory = new Map<string, number>();
  for (const e of pkg.entries) {
    byCategory.set(e.category, (byCategory.get(e.category) ?? 0) + 1);
  }
  for (const [cat, count] of [...byCategory].sort()) {
    lines.push(`  ${cat}: ${count}`);
  }

  lines.push('', 'Entries:');
  for (const e of pkg.entries) {
    lines.push(`  ${e.disposition.padEnd(16)} ${e.name.padEnd(40)} [${e.namespace}] ${e.reason}`);
  }

  return lines.join('\n');
}

/** Strict labelled-record parser. Page titles and unrelated body keywords are not identity proof. */
export function genericSourceClaimExtractor(sourceText: string): EntityClaim[] {
  const claims: EntityClaim[] = [];
  const fields: Record<string, ClaimKind> = {
    'Official Name': 'official_name', 'Registered Name': 'official_name',
    'Registration No': 'registration_number', 'Registration Number': 'registration_number',
    'Enterprise Number': 'registration_number', 'Municipal Code': 'geographic_identifier',
    'Geographic Code': 'geographic_identifier', 'Map Version': 'boundary_version',
    'Boundary Version': 'boundary_version', 'Alias': 'alias',
  };
  const categories: Record<string, GeneralEntityCategory> = {
    'Private Company': 'company', 'Public Company': 'company',
    'Registered Political Party': 'political_party', 'Constitutional Body': 'institution',
    'Statutory Body': 'institution', 'Metropolitan Municipality': 'geography',
    'Local Municipality': 'geography', 'District Municipality': 'geography', 'Ward': 'geography',
  };
  let offset = 0;
  for (const line of sourceText.split('\n')) {
    const colon = line.indexOf(':');
    if (colon >= 0 && !/[<>]/u.test(line)) {
      const field = line.slice(0, colon), value = line.slice(colon + 1).trim();
      const category = ['Enterprise Type', 'Entity Type', 'Geographic Type'].includes(field) ? categories[value] : undefined;
      const kind = category ? 'category' : fields[field];
      if (kind && value) {
        const start = Array.from(sourceText.slice(0, offset + line.indexOf(value, colon + 1))).length;
        claims.push({ kind, value: category ?? value, span: { start, end: start + Array.from(value).length, text: value }, basis: category ? 'derived' : 'explicit' });
      }
    }
    offset += line.length + 1;
  }
  return claims;
}
