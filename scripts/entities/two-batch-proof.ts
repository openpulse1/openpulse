#!/usr/bin/env tsx
/**
 * Phase 3.7 milestone 1 exit evidence, on an owned network-isolated local replica (--target local)
 * or on the rehearsal database openpulse_rehearsal (--target rehearsal). Production is never a target:
 * the rehearsal host and database are fixed here, and every transaction refuses any other database.
 * I publish batch A, then B, then B again through the real guarded writers, using original HTTP
 * response bytes captured from the guard's own publishers, and assert what must survive.
 * Dump rows remain the source for matters and evidence connections. plan changes nothing; apply
 * needs the typed yes on stdin. The verdict is PASS only if every check passes.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { normalizeEntityName } from '../../lib/ai/entity-name-matcher';
import { buildPersonCollection, personCollectionProfiles } from '../../lib/entities/connectors/people';
import { buildEvidenceConnection } from '../../lib/entities/connections';
import { CORPUS_COLUMNS, corpusSourceFor, type CorpusSource } from '../../lib/entities/corpus-discovery';
import { sha256, stableJson } from '../../lib/entities/discovery';
import type { IdentitySource } from '../../lib/entities/evidence';
import { classifyMatterPair, normalizeMatterReference, type MatterRecord } from '../../lib/entities/matters';
import { createObservation } from '../../lib/entities/observations';
import { personIdentityKey, personPhrase, personPublisherPolicy, preparePersonIdentityArchive,
  type PersonCanonical, type PersonIdentityArchive } from '../../lib/entities/person-identity';
import { preparePersonPublication, submitPersonPublication, type PersonPublicationRequest } from '../../lib/entities/person-publication';
import { assessRetainedPersonEvidence, type PersonResearchSource } from '../../lib/entities/person-research';
import { CAPTURE_ROOT, captureMetaSchema, retainedText, type CaptureMeta } from './capture-person-evidence';

const ROOT = resolve(__dirname, '../..');
const EVIDENCE = '/home/lunga/openpulse-evidence/two-batch-20261105';
const DOCKER = '/usr/bin/docker';
const AZ = '/usr/bin/az';
const SLEEP = '/usr/bin/sleep';
const REHEARSAL = { host: 'pg-openpulse-primary-prod.postgres.database.azure.com', database: 'openpulse_rehearsal',
  image: 'postgres:17-alpine' } as const;
const MAX_OUTPUT = 64_000_000;
const MIGRATIONS = [
  'supabase/migrations/20261017010000_general_person_identity_evidence.sql',
  'supabase/migrations/20261105090000_entity_matters.sql',
  'supabase/migrations/20261105100000_entity_dependencies.sql',
  'supabase/migrations/20261105110000_entity_retraction_reads.sql',
  'supabase/migrations/20261106090000_entity_link_fixes.sql',
  'supabase/migrations/20261107100000_entity_retraction_guards.sql',
  'supabase/migrations/20261107110000_entity_matter_guards.sql',
  'supabase/migrations/20261107120000_entity_identity_allocation.sql',
  'supabase/migrations/20261107130000_entity_readiness_diagnostics.sql',
  'supabase/migrations/20261107140000_entity_held_source_lookup.sql',
  'supabase/migrations/20261107150000_entity_identity_cue_scope.sql',
  'supabase/migrations/20261107170000_entity_question_reference.sql',
] as const;

const hex = z.string().regex(/^[a-f0-9]{64}$/u);
const spanFields = { span_start: z.number().int().nonnegative(), span_end: z.number().int().positive(), span_sha256: hex };
const capturePointer = z.object({ capture_id: z.string().regex(/^c-[a-f0-9]{16}$/u), url: z.url(), raw_sha256: hex, text_sha256: hex, ...spanFields }).strict();
const rolePointer = z.object({ value: z.string().min(1).max(300), capture_id: z.string().regex(/^c-[a-f0-9]{16}$/u), ...spanFields }).strict();
const person = z.object({ id: z.uuid(), name: z.string().min(3).max(256), domain: z.enum(['madlanga', 'mp', 'new']),
  anchor: z.string().min(5).max(120), sources: z.array(capturePointer).min(3).max(10), roles: z.array(rolePointer).max(10) }).strict();
const heldPointer = z.object({ table: z.enum(['articles', 'knowledge_chunks', 'pmg_content']), id: z.uuid(), sha256: hex, ...spanFields }).strict();
const participant = z.object({ person_id: z.uuid(),
  role: z.enum(['witness', 'implicated_person', 'investigator', 'evidence_leader', 'complainant', 'respondent']), source: heldPointer }).strict();
const matter = z.object({ key: z.string().min(1).max(100), name: z.string().min(1).max(300),
  issuing_authority: z.string().min(1).max(300), jurisdiction: z.string().min(1).max(100),
  record_type: z.string().min(1).max(100), reference: z.string().min(1).max(300),
  authority_span_text: z.string().min(2).max(200), reference_source: heldPointer, authority_source: heldPointer,
  participants: z.array(participant).max(20) }).strict();
const connection = z.object({ person_id: z.uuid(), source: heldPointer }).strict();
const batchSchema = z.object({ version: z.literal('entity-m1-batch-v2'), batch: z.enum(['A', 'B']),
  founder_check: z.literal('pending'), reviewed_at: z.iso.datetime({ offset: true }),
  people: z.array(person).min(1).max(5), matters: z.array(matter).min(1).max(2), connections: z.array(connection).max(20) }).strict();
type Batch = z.infer<typeof batchSchema>;
type Person = z.infer<typeof person>;
type HeldPointer = z.infer<typeof heldPointer>;
const manifestSchema = z.object({ version: z.literal('entity-m1-local-replica-v1'), container: z.string(),
  database: z.literal('two_batch'), imageId: z.string().regex(/^sha256:[a-f0-9]{64}$/u), dumpSha256: hex,
  worktree: z.string(), migrations: z.array(z.object({ file: z.string(), sha256: hex })).length(MIGRATIONS.length) }).passthrough();
type Manifest = z.infer<typeof manifestSchema>;
type HeldRow = Record<string, unknown>;
interface HeldSource { row: HeldRow; source: NonNullable<ReturnType<typeof corpusSourceFor>> }
interface Capture { meta: CaptureMeta; raw: string; text: string }
interface Check { name: string; status: 'PASS' | 'FAIL'; detail: unknown }
interface HistoryRow { publicationHash: string; publicationRevision: string; versionId: string;
  receiptSha256: string; bindingVersionSha256: string; claims: Array<{ kind: string; value: string; source_ids: string[] }> }
type Prepared = ReturnType<typeof archiveFor>;

function requireCondition(value: unknown, code: string): asserts value {
  if (!value) throw new Error(code);
}
function literal(value: string): string { return "'" + value.replaceAll("'", "''") + "'"; }
function jsonLiteral(value: unknown): string { return literal(stableJson(value)) + '::jsonb'; }
function safeFailure(error: unknown): string {
  if (error instanceof z.ZodError) return 'FIXTURE_OR_MANIFEST_SCHEMA_INVALID';
  if (error instanceof Error && error.cause instanceof Error) return safeFailure(error.cause);
  return error instanceof Error && /^[A-Z][A-Z0-9_]+(?::[^\n]{0,300})?$/u.test(error.message) ? error.message : 'LOCAL_PROOF_FAILED';
}
function digestFile(file: string): string { return createHash('sha256').update(readFileSync(file)).digest('hex'); }
type Target = { kind: 'local'; container: string } | { kind: 'rehearsal'; user: string };
function docker(args: string[], input?: string, password?: string): string {
  try {
    return execFileSync(DOCKER, ['--host', 'unix:///var/run/docker.sock', ...args], {
      input, encoding: 'utf8', maxBuffer: MAX_OUTPUT, timeout: 300_000,
      env: { NODE_ENV: 'production', PATH: process.env.PATH, LANG: 'C.UTF-8', ...(password ? { PGPASSWORD: password } : {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();
  } catch (error) {
    const stderr = error !== null && typeof error === 'object' && 'stderr' in error ? String(error.stderr) : '';
    if (process.env.PROOF_DEBUG_STDERR === '1') process.stderr.write('[sql stderr] ' + stderr.slice(0, 300).replaceAll(/\s+/gu, ' ') + '\n');
    const code = /ERROR:\s*(?:[A-Z0-9]{5}:\s*)?([A-Z][A-Z0-9_]+)\b/u.exec(stderr)?.[1];
    throw new Error(code ?? 'LOCAL_DOCKER_OR_SQL_FAILED');
  }
}
// An Entra token lasts about an hour, and az returns its cached token, which may already be most of the
// way through that hour (19 Nov: a token expired mid-proof). I read the token's own expiry and renew it
// when fewer than ten minutes remain. It only ever travels in the child's environment.
let token: { value: string; expiresAt: number } | null = null;
function rehearsalToken(forceRenew = false): string {
  if (!forceRenew && token && token.expiresAt - Date.now() > 10 * 60_000) return token.value;
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    try {
      const [value, expires] = execFileSync(AZ, ['account', 'get-access-token', '--resource-type', 'oss-rdbms',
        '--query', '[accessToken, expires_on]', '-o', 'tsv'],
      { encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'ignore'] }).trim().split(/\s+/u);
      const expiresAt = Number(expires) * 1000;
      if (value && Number.isFinite(expiresAt) && expiresAt - Date.now() > 10 * 60_000) { token = { value, expiresAt }; return value; }
    } catch { /* retried below */ }
    execFileSync(SLEEP, ['15']);
  }
  throw new Error('REHEARSAL_TOKEN_UNAVAILABLE');
}
// psql failures that happen before any SQL reaches the server: retrying cannot apply anything twice.
const CONNECT_FAILURE = /access token has expired|could not translate host name|could not connect to server|connection refused|timeout expired|network is unreachable|no route to host|temporary failure in name resolution/iu;
function dockerConnectRetry(args: string[], input: string, password: (renew: boolean) => string): string {
  let renew = false;
  for (let attempt = 1; ; attempt += 1) {
    try {
      return execFileSync(DOCKER, ['--host', 'unix:///var/run/docker.sock', ...args], {
        input, encoding: 'utf8', maxBuffer: MAX_OUTPUT, timeout: 300_000,
        env: { NODE_ENV: 'production', PATH: process.env.PATH, LANG: 'C.UTF-8', PGPASSWORD: password(renew) }, stdio: ['pipe', 'pipe', 'pipe'],
      }).trim();
    } catch (error) {
      const stderr = error !== null && typeof error === 'object' && 'stderr' in error ? String(error.stderr) : '';
      renew = /access token has expired/iu.test(stderr);
      if (CONNECT_FAILURE.test(stderr) && attempt < 6) { execFileSync(SLEEP, ['10']); continue; }
      if (process.env.PROOF_DEBUG_STDERR === '1') process.stderr.write('[sql stderr] ' + stderr.slice(0, 300).replaceAll(/\s+/gu, ' ') + '\n');
      const code = /ERROR:\s*(?:[A-Z0-9]{5}:\s*)?([A-Z][A-Z0-9_]+)\b/u.exec(stderr)?.[1];
      throw new Error(code ?? 'LOCAL_DOCKER_OR_SQL_FAILED');
    }
  }
}
function sql<T>(target: Target, query: string, write = false, service = false): T {
  const transaction = write ? 'begin;' : 'begin read only;';
  const body = `${transaction}\nset local statement_timeout='180000';\nset local lock_timeout='5000';\n${service ? 'set local role service_role;' : ''}\n${query};\ncommit;\n`;
  const output = target.kind === 'local'
    ? docker(['exec', '-i', target.container, 'psql', '-X', '-qAt', '-U', 'postgres', '-d', 'two_batch',
      '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=terse'], body)
    : dockerConnectRetry(['run', '--rm', '-i', '-e', 'PGPASSWORD', REHEARSAL.image, 'psql',
      `host=${REHEARSAL.host} dbname=${REHEARSAL.database} user=${target.user} sslmode=require connect_timeout=15 keepalives=1 keepalives_idle=30`,
      '-X', '-qAt', '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=terse'],
    `do $guard$ begin if current_database() <> '${REHEARSAL.database}' then raise exception 'NOT_THE_REHEARSAL_DATABASE'; end if; end $guard$;\n${body}`,
    renew => rehearsalToken(renew));
  try { return JSON.parse(output) as T; } catch { throw new Error('LOCAL_SQL_RESULT_INVALID'); }
}
function underEvidence(file: string): string {
  const target = resolve(file), rel = relative(EVIDENCE, target);
  requireCondition(rel !== '' && rel !== '..' && !rel.startsWith('..' + sep) && !rel.startsWith(sep), 'EVIDENCE_PATH_REQUIRED');
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  const actual = realpathSync(dirname(target));
  requireCondition(actual === EVIDENCE || actual.startsWith(EVIDENCE + sep), 'EVIDENCE_SYMLINK_REJECTED');
  return target;
}
export function options(argv: string[]) {
  const command = argv[0] ?? 'plan';
  requireCondition(command === 'plan' || command === 'apply', 'INVALID_PROOF_COMMAND');
  const values = new Map<string, string>();
  for (let index = 1; index < argv.length; index += 2) {
    const key = argv[index], value = argv[index + 1];
    requireCondition(['--target', '--container', '--manifest', '--out'].includes(key) && value && !values.has(key), 'INVALID_PROOF_OPTION');
    values.set(key, value);
  }
  requireCondition(values.has('--out'), 'PROOF_PATHS_REQUIRED');
  const out = underEvidence(values.get('--out')!);
  const kind = values.get('--target') ?? 'local';
  if (kind === 'rehearsal') {
    requireCondition(!values.has('--container') && !values.has('--manifest'), 'REHEARSAL_TAKES_NO_CONTAINER_OR_MANIFEST');
    const user = execFileSync(AZ, ['account', 'show', '--query', 'user.name', '-o', 'tsv'], { encoding: 'utf8', timeout: 60_000 }).trim();
    const [local, domain, ...rest] = user.split('@');
    requireCondition(rest.length === 0 && /^[\w.+#-]+$/u.test(local ?? '') && /^[\w.-]+$/u.test(domain ?? ''), 'REHEARSAL_SIGNED_IN_USER_REQUIRED');
    return { command, target: { kind: 'rehearsal', user } as Target, manifest: null, out };
  }
  requireCondition(kind === 'local', 'INVALID_PROOF_TARGET');
  const container = values.get('--container') ?? '';
  requireCondition(/^openpulse-two-batch-[a-z0-9][a-z0-9-]{0,60}$/u.test(container), 'LOCAL_REPLICA_NAME_REQUIRED');
  requireCondition(values.has('--manifest'), 'PROOF_PATHS_REQUIRED');
  return { command, target: { kind: 'local', container } as Target, manifest: underEvidence(values.get('--manifest')!), out };
}
function guardReplica(container: string, manifest: Manifest) {
  requireCondition(manifest.container === container && manifest.worktree === ROOT && realpathSync(ROOT) === ROOT, 'REPLICA_MANIFEST_TARGET_MISMATCH');
  requireCondition(manifest.migrations.every((migration, index) => migration.file === MIGRATIONS[index]), 'REPLICA_MIGRATION_ORDER_MISMATCH');
  const inspected = JSON.parse(docker(['inspect', container])) as Array<{
    Image: string; State: { Running: boolean }; Config: { Labels: Record<string, string> };
    HostConfig: { NetworkMode: string; PortBindings: Record<string, unknown> | null; Tmpfs: Record<string, string> };
    NetworkSettings: { Ports: Record<string, unknown> | null };
  }>;
  requireCondition(inspected.length === 1, 'LOCAL_REPLICA_INSPECTION_REQUIRED');
  const item = inspected[0];
  requireCondition(item.State.Running && item.Image === manifest.imageId, 'LOCAL_REPLICA_IMAGE_MISMATCH');
  requireCondition(item.Config.Labels['openpulse.two-batch.local-replica'] === 'true'
    && item.Config.Labels['openpulse.two-batch.worktree'] === ROOT, 'LOCAL_REPLICA_OWNERSHIP_REQUIRED');
  requireCondition(item.HostConfig.NetworkMode === 'none' && Object.keys(item.HostConfig.PortBindings ?? {}).length === 0
    && Object.values(item.NetworkSettings.Ports ?? {}).every(value => value === null), 'NETWORK_ISOLATION_REQUIRED');
  requireCondition(Object.hasOwn(item.HostConfig.Tmpfs ?? {}, '/var/lib/postgresql/data'), 'TMPFS_REPLICA_REQUIRED');
  for (const migration of manifest.migrations) {
    const file = resolve(ROOT, migration.file);
    requireCondition(file.startsWith(join(ROOT, 'supabase/migrations') + sep) && digestFile(file) === migration.sha256, 'REPLICA_MIGRATION_HASH_MISMATCH');
  }
  const state = sql<{ database: string; bytes: number; disabledTriggers: number; extensions: string[] }>({ kind: 'local', container },
    `select jsonb_build_object('database',current_database(),'bytes',pg_database_size(current_database()),
      'disabledTriggers',(select count(*) from pg_trigger t join pg_class c on c.oid=t.tgrelid join pg_namespace n on n.oid=c.relnamespace
        where not t.tgisinternal and n.nspname='public' and t.tgenabled='D'),
      'extensions',(select jsonb_agg(extname order by extname) from pg_extension))`);
  requireCondition(state.database === 'two_batch' && state.bytes < 2_147_483_648, 'LOCAL_REPLICA_SIZE_OR_DATABASE_INVALID');
  requireCondition(state.disabledTriggers === 0, 'LOCAL_REPLICA_TRIGGER_DISABLED');
  requireCondition(state.extensions.includes('vector') && state.extensions.includes('postgis'), 'LOCAL_REPLICA_EXTENSIONS_MISSING');
  return { network: item.HostConfig.NetworkMode, disabledTriggers: state.disabledTriggers, extensions: state.extensions, databaseBytes: state.bytes };
}
/** The rehearsal copy: the fixed database, triggers on, extensions present, and nothing published by an earlier run. */
function guardRehearsal(target: Target) {
  requireCondition(target.kind === 'rehearsal', 'REHEARSAL_TARGET_REQUIRED');
  const state = sql<{ database: string; bytes: number; disabledTriggers: number; extensions: string[]; peopleReceipts: number;
    connections: number; serviceRoleMember: boolean }>(target,
    `select jsonb_build_object('database',current_database(),'bytes',pg_database_size(current_database()),
      'disabledTriggers',(select count(*) from pg_trigger t join pg_class c on c.oid=t.tgrelid join pg_namespace n on n.oid=c.relnamespace
        where not t.tgisinternal and n.nspname='public' and t.tgenabled='D'),
      'extensions',(select jsonb_agg(extname order by extname) from pg_extension),
      'peopleReceipts',(select count(*) from public.entity_publication_receipts where manifest->>'registerId'='za-verified-people'),
      'connections',(select count(*) from public.entity_evidence_connections),
      'serviceRoleMember',pg_has_role(current_user,'service_role','MEMBER'))`);
  requireCondition(state.database === REHEARSAL.database, 'NOT_THE_REHEARSAL_DATABASE');
  requireCondition(state.disabledTriggers === 0, 'REHEARSAL_TRIGGER_DISABLED');
  requireCondition(state.extensions.includes('vector') && state.extensions.includes('postgis'), 'REHEARSAL_EXTENSIONS_MISSING');
  requireCondition(state.serviceRoleMember, 'REHEARSAL_OPERATOR_CANNOT_ACT_AS_SERVICE_ROLE');
  requireCondition(state.peopleReceipts === 0 && state.connections === 0, 'FRESH_REHEARSAL_REQUIRED');
  return { database: state.database, databaseBytes: state.bytes, disabledTriggers: state.disabledTriggers, extensions: state.extensions };
}
/** The functions the proof depends on must be byte-identical to their last definition in the applied migrations. */
function guardBodiesMatchMigrations(target: Target) {
  const definitions = new Map<string, string>();
  for (const migration of MIGRATIONS) {
    const text = readFileSync(resolve(ROOT, migration), 'utf8');
    for (const match of text.matchAll(/create (?:or replace )?function public\.([a-z_0-9]+)\([^$]*?as \$(\w*)\$([\s\S]*?)\$\2\$/gu)) definitions.set(match[1], match[3]);
  }
  const names = ['validate_person_identity_archive', 'publish_person_identities', 'store_entity_register', 'validate_entity_authority_binding',
    'validate_person_evidence_connection', 'guard_entity_connection_insert', 'guard_person_name_surface', 'guard_person_publication_complete',
    'store_evidence_connections', 'store_matter', 'record_entity_link_dependencies', 'entity_dependents', 'retract_evidence_connection',
    'guard_entity_dependencies_append_only', 'lookup_person_entity_evidence', 'lookup_nonperson_entity_evidence', 'list_readable_person_identities',
    'entity_source_record_key', 'entity_held_source_text',
    'entity_dependents_complete', 'queue_retracted_connection_dependants', 'queue_on_evidence_retraction', 'queue_dependency_on_retracted',
    'guard_entity_matter_participant', 'guard_entity_matter_anchor', 'person_mention_attachment', 'person_mention_tokens_at', 'person_read_failure_code',
    'entity_graph_lock', 'person_mention_grammar_attachment', 'matter_question_anchor_problem', 'guard_entity_matter_question_anchor'];
  const installed = sql<Record<string, string>>(target, `select jsonb_object_agg(p.proname,p.prosrc) from pg_proc p join pg_namespace n on n.oid=p.pronamespace
    where n.nspname='public' and p.proname in (${names.map(literal).join(',')})`);
  for (const name of names) {
    requireCondition(definitions.has(name), 'GUARD_DEFINITION_NOT_IN_MIGRATIONS:' + name);
    requireCondition(installed[name] === definitions.get(name), 'GUARD_BODY_DIFFERS_FROM_MIGRATION:' + name);
  }
  const triggers = sql<string[]>(target, `select coalesce(jsonb_agg(c.relname||'.'||t.tgname order by c.relname,t.tgname),'[]'::jsonb) from pg_trigger t
    join pg_class c on c.oid=t.tgrelid join pg_namespace n on n.oid=c.relnamespace where not t.tgisinternal and n.nspname='public' and c.relname like 'entity%' and t.tgenabled<>'D'`);
  for (const required of ['entity_person_name_surfaces.entity_person_name_surfaces_immutable', 'entity_publication_receipts.entity_person_publication_complete',
    'entity_authority_bindings.entity_authority_bindings_dependencies', 'entity_evidence_connections.entity_evidence_connections_dependencies',
    'entity_matter_participants.entity_matter_participants_dependencies', 'entity_dependencies.entity_dependencies_append_only',
    'entity_publication_binding_versions.entity_publication_binding_versions_dependencies',
    'entity_evidence_retractions.entity_evidence_retractions_queue', 'entity_dependencies.entity_dependencies_queue_if_retracted',
    'entity_evidence_retractions.entity_evidence_retractions_append_only', 'entity_matter_participants.entity_matter_participants_guard',
    'entity_matter_anchors.entity_matter_anchors_guard', 'entity_matter_anchors.entity_matter_anchors_dependencies',
    'entity_evidence_retractions.entity_evidence_retractions_lock', 'entity_matter_anchors.entity_matter_anchors_question_rules']) {
    requireCondition(triggers.includes(required), 'REQUIRED_TRIGGER_MISSING:' + required);
  }
  return { functionsCompared: names.length, enabledEntityTriggers: triggers.length };
}
function spanOf(text: string, pointer: { span_start: number; span_end: number; span_sha256: string }): string {
  const characters = Array.from(text);
  requireCondition(pointer.span_end > pointer.span_start && pointer.span_end <= characters.length
    && pointer.span_end - pointer.span_start <= 4000, 'FIXTURE_SPAN_INVALID');
  const quote = characters.slice(pointer.span_start, pointer.span_end).join('');
  requireCondition(sha256(quote) === pointer.span_sha256, 'FIXTURE_SPAN_HASH_MISMATCH');
  return quote;
}

/** Retained checksums, retained bytes and fixture hashes must all agree before anything is published. */
function loadCaptures(pointers: Array<z.infer<typeof capturePointer>>) {
  const sums = new Map(readFileSync(join(CAPTURE_ROOT, 'SHA256SUMS'), 'utf8').split('\n').filter(Boolean)
    .map(line => [line.slice(66), line.slice(0, 64)] as const));
  const captures = new Map<string, Capture>();
  for (const pointer of pointers) {
    if (captures.has(pointer.capture_id)) continue;
    const bodyPath = join(CAPTURE_ROOT, pointer.capture_id, 'response.bin'), metaPath = join(CAPTURE_ROOT, pointer.capture_id, 'meta.json');
    const bytes = readFileSync(bodyPath), meta = captureMetaSchema.parse(JSON.parse(readFileSync(metaPath, 'utf8')));
    requireCondition(sums.get(pointer.capture_id + '/response.bin') === createHash('sha256').update(bytes).digest('hex'), 'CAPTURE_CHECKSUM_MISMATCH');
    requireCondition(sums.get(pointer.capture_id + '/meta.json') === digestFile(metaPath), 'CAPTURE_CHECKSUM_MISMATCH');
    requireCondition(meta.usable && meta.status === 200 && meta.raw_sha256 === pointer.raw_sha256 && meta.requested_url === pointer.url, 'CAPTURE_POINTER_MISMATCH');
    requireCondition(new URL(meta.final_url).protocol === 'https:' && personPublisherPolicy(meta.final_url), 'CAPTURE_PUBLISHER_NOT_ON_GUARD_LIST');
    const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    requireCondition(createHash('sha256').update(Buffer.from(raw, 'utf8')).digest('hex') === pointer.raw_sha256, 'CAPTURE_NOT_LOSSLESS_UTF8');
    const text = retainedText(raw);
    requireCondition(sha256(text) === pointer.text_sha256, 'CAPTURE_TEXT_HASH_MISMATCH');
    captures.set(pointer.capture_id, { meta, raw, text });
  }
  return captures;
}
function retainedSource(capture: Capture, name: string) {
  const policy = personPublisherPolicy(capture.meta.final_url);
  requireCondition(policy, 'PERSON_PUBLISHER_POLICY_REQUIRED');
  const source: PersonResearchSource = { source_id: capture.meta.capture_id, requested_url: capture.meta.requested_url,
    final_url: capture.meta.final_url, publisher: policy.editorialGroup, editorial_group: policy.editorialGroup,
    source_class: policy.sourceClass, title: capture.meta.title ?? name, collected_at: capture.meta.fetched_at, published_at: null,
    http_status: 200, content_type: capture.meta.content_type, raw_path: capture.meta.capture_id + '/response.bin', raw_sha256: capture.meta.raw_sha256,
    text_path: capture.meta.capture_id + '/response.bin#retained-text', text_sha256: sha256(capture.text) };
  return { source, raw: capture.raw, text: capture.text };
}
function census(target: Target): PersonCanonical[] {
  const result = sql<PersonCanonical[]>(target,
    "select coalesce(jsonb_agg(jsonb_build_object('id',id,'name',name,'type',type::text,'metadata',metadata) order by id),'[]'::jsonb) from public.entities");
  requireCondition(result.length <= 10000 && new Set(result.map(row => row.id)).size === result.length, 'PERSON_CENSUS_INCOMPLETE');
  return result;
}
function archiveFor(batch: Batch, owners: PersonCanonical[], captures: Map<string, Capture>, expectedRevisions: Map<string, string>) {
  const now = Date.now();
  const people: PersonIdentityArchive['people'] = batch.people.map(input => {
    const retained = input.sources.map(pointer => retainedSource(captures.get(pointer.capture_id)!, input.name));
    const checks = input.sources.map(pointer => {
      const quote = spanOf(captures.get(pointer.capture_id)!.text, pointer);
      requireCondition(personPhrase(quote, input.name), 'IDENTITY_NAME_NOT_IN_CAPTURED_SPAN');
      return { source_id: pointer.capture_id, purpose: 'identity' as const, passages: [{ quote }] };
    });
    const claims: PersonIdentityArchive['people'][number]['entity']['claims'] = [];
    for (const role of input.roles) {
      const capture = captures.get(role.capture_id), check = checks.find(row => row.source_id === role.capture_id);
      requireCondition(capture && check, 'ROLE_SOURCE_NOT_IDENTITY_CHECKED');
      const quote = spanOf(capture.text, role);
      requireCondition(quote.includes(role.value) && personPhrase(quote, input.name), 'ROLE_VALUE_NOT_IN_CAPTURED_SPAN');
      if (!check.passages.some(passage => passage.quote === quote)) check.passages.push({ quote });
      claims.push({ kind: 'office', value: role.value, valid_from: null, valid_to: null, source_ids: [role.capture_id] });
    }
    const entity = { canonical_id: input.id, candidate_id: sha256('entity-m1-local:' + input.id), canonical_name: input.name,
      disposition: 'supported' as const, authority: null, checks, claims, notes: ['Local replica mechanics; founder check pending.'],
      gaps: ['No public role interval is inferred from retained office claims.'] };
    const reference = Date.parse(batch.reviewed_at);
    const assessment = assessRetainedPersonEvidence(entity, retained, now);
    requireCondition(assessment.state === 'ready_for_identity_review', 'PERSON_RESEARCH_PROOF_REQUIRED:' + assessment.reasons.join(','));
    requireCondition(retained.every(row => Date.parse(row.source.collected_at) <= reference), 'CAPTURE_AFTER_REVIEW_CLOCK');
    const forms = [normalizeEntityName(input.name)];
    const distinctFrom = owners.filter(owner => owner.id !== input.id && [owner.name,
      ...(Array.isArray(owner.metadata?.aliases) ? owner.metadata.aliases.filter((value): value is string => typeof value === 'string') : []),
      ...(typeof owner.metadata?.alias === 'string' ? [owner.metadata.alias] : [])]
      .some(value => forms.includes(normalizeEntityName(value))));
    const anchorSources = checks.filter(check => check.passages.some(passage =>
      personPhrase(passage.quote, input.anchor) && personPhrase(passage.quote, input.name))).map(check => check.source_id);
    return { entity, sources: retained, review: { candidateSha256: assessment.candidateSha256, decision: 'accept_identity' as const,
      canonicalId: input.id, expected: owners.find(owner => owner.id === input.id) ?? null,
      expectedPublicationRevision: expectedRevisions.get(input.id) ?? null, anchors: [{ value: input.anchor, sourceIds: anchorSources }],
      distinctFrom, reviewedAt: batch.reviewed_at,
      rationale: 'I bind this local mechanics candidate to retained HTTP responses and a complete local canonical census; founder check is pending.' } };
  });
  const archive: PersonIdentityArchive = { version: 'person-identity-archive-v1', people };
  preparePersonIdentityArchive(archive, owners, now);
  const collection = buildPersonCollection(archive, now);
  return { archive, collection, request: preparePersonPublication(collection, now) };
}
function loadHeld(target: Target, pointer: HeldPointer): HeldSource {
  const columns = CORPUS_COLUMNS[pointer.table as CorpusSource];
  const row = sql<HeldRow | null>(target,
    `select (select to_jsonb(held) from (select ${columns} from public.${pointer.table} where id=${literal(pointer.id)}::uuid) held)`);
  requireCondition(row && String(row.id) === pointer.id, 'HELD_SOURCE_RECORD_MISSING');
  const source = corpusSourceFor(pointer.table as CorpusSource, row);
  requireCondition(source && source.text.length <= 1_000_000 && source.sourceSha256 === pointer.sha256, 'HELD_SOURCE_HASH_MISMATCH');
  spanOf(source.text, pointer);
  return { row, source };
}
function held(sources: Map<string, HeldSource>, pointer: HeldPointer): HeldSource {
  const record = sources.get(pointer.table + ':' + pointer.id);
  requireCondition(record, 'HELD_SOURCE_RECORD_MISSING');
  return record;
}
function readable(target: Target) {
  const result = sql<{ rows: Array<{ identity_key: string; publication_revision: string; owner: { id: string; name: string } }>;
    nextCursor: string | null; readiness: { state: string; diagnosticCount: number; registerDiagnosticCount: number } }>(target,
    'select public.list_readable_person_identities(null,100,null,null)', false, true);
  requireCondition(result.readiness.state === 'ready' && result.nextCursor === null, 'PERSON_READABLE_PAGE_INCOMPLETE');
  requireCondition(Number(result.readiness.diagnosticCount) === 0 && Number(result.readiness.registerDiagnosticCount) === 0, 'PERSON_READINESS_DIAGNOSTICS_PRESENT');
  return result.rows;
}
function nameLookup(target: Target, name: string) {
  return sql<Array<{ identity_key: string }>>(target, `select coalesce(jsonb_agg(to_jsonb(r)),'[]'::jsonb) from public.find_person_entity_register_names(array[${literal(normalizeEntityName(name))}],null) r`, false, true);
}
function history(target: Target, id: string): HistoryRow[] {
  return sql<HistoryRow[]>(target, `select coalesce(jsonb_agg(jsonb_build_object(
    'publicationHash',r.id,'publicationRevision',r.publication_revision::text,'versionId',v.version_id,
    'receiptSha256',encode(sha256(convert_to(to_jsonb(r)::text,'UTF8')),'hex'),
    'bindingVersionSha256',encode(sha256(convert_to(to_jsonb(v)::text,'UTF8')),'hex'),
    'claims',person->'entity'->'claims') order by r.publication_revision),'[]'::jsonb)
    from public.entity_publication_receipts r join public.entity_publication_binding_versions v on v.publication_hash=r.id
    join public.entity_register_versions a on a.id=v.version_id
    cross join lateral jsonb_array_elements((a.collection->>'raw')::jsonb->'people') person
    where v.identity_key=${literal(personIdentityKey(id))} and person#>>'{review,canonicalId}'=${literal(id)}`, false, true);
}
const FINGERPRINT_TABLES = ['entities', 'entity_register_versions', 'entity_register_heads', 'entity_register_names',
  'entity_authority_bindings', 'entity_publication_receipts', 'entity_publication_binding_versions', 'entity_person_name_surfaces',
  'entity_discovery_observations', 'entity_evidence_connections', 'entity_matter_anchors', 'entity_matter_participants',
  'entity_dependencies', 'entity_reevaluation_queue', 'entity_evidence_retractions'];
/**
 * Per-table row-set digest: the count plus two sums of per-row md5 halves, folded into sha256.
 * It is order-independent and streams in one pass with no sort, so it also works on
 * rehearsal's 829,000-row entity_discovery_observations (the earlier sorted string_agg timed
 * out there and would pass Postgres's 1 GB value limit). Any added, removed or changed row
 * changes it.
 */
function fingerprint(target: Target) {
  const perTable = FINGERPRINT_TABLES.map(name => `select ${literal(name)} name,jsonb_build_object('count',count(*),'sha256',
    encode(sha256(convert_to(count(*)::text||':'||coalesce(sum(('x'||substr(md5(t::text),1,15))::bit(60)::bigint::numeric),0)::text
      ||':'||coalesce(sum(('x'||substr(md5(t::text),16,15))::bit(60)::bigint::numeric),0)::text,'UTF8')),'hex')) value from public.${name} t`);
  return sql<Record<string, { count: number; sha256: string }>>(target, `select jsonb_object_agg(name,value) from (${perTable.join(' union all ')}) checks`);
}
function revisionSequence(target: Target) {
  return sql<number>(target, 'select to_jsonb(last_value) from public.person_publication_revision_seq');
}
function sameRows(actual: unknown, expected: unknown, code: string) { requireCondition(stableJson(actual) === stableJson(expected), code); }
function matterPayload(input: z.infer<typeof matter>, sources: Map<string, HeldSource>, existingId?: string) {
  const anchor = input.reference_source;
  return { ...(existingId ? { matter_id: existingId } : { name: input.name }),
    anchors: [{ issuing_authority: input.issuing_authority, jurisdiction: input.jurisdiction, record_type: input.record_type,
      reference: input.reference, source_identity: anchor.table, source_record_id: anchor.id, source_sha256: anchor.sha256 }],
    participants: input.participants.map(item => {
      held(sources, item.source);
      return { entity_id: item.person_id, role: item.role, level: 'confirmed', source_identity: item.source.table,
        source_record_id: item.source.id, source_sha256: item.source.sha256, span_start: item.source.span_start, span_end: item.source.span_end };
    }) };
}
function storeMatters(target: Target, batch: Batch, sources: Map<string, HeldSource>, ids: Map<string, string>) {
  for (const input of batch.matters) {
    const id = sql<string>(target, `select to_jsonb(public.store_matter(${jsonLiteral(matterPayload(input, sources, ids.get(input.key)))}))`, true, true);
    if (ids.has(input.key)) sameRows(id, ids.get(input.key), 'MATTER_REPLAY_CHANGED_ID');
    ids.set(input.key, id);
  }
}
function makeConnection(input: Person, prepared: Prepared, heldSource: HeldSource, pointer: HeldPointer) {
  // The window rule is the corpus scanner's (observeCorpusSource); only the exact mention comes from the fixture.
  const characters = Array.from(heldSource.source.text), offset = pointer.span_start;
  const windowStart = Math.max(0, Math.floor(offset / 1200) * 1200 - 200);
  const text = characters.slice(windowStart, windowStart + 1800).join('');
  const mention = spanOf(heldSource.source.text, pointer);
  requireCondition(mention === input.name, 'CONNECTION_POINTER_MUST_BE_THE_NAME_MENTION');
  const start = offset - windowStart;
  const observation = createObservation({ ...heldSource.source, sourceRecordId: pointer.id + ':' + windowStart, text,
    contentSha256: sha256(text), name: mention, start, end: start + Array.from(mention).length,
    extractionVersion: 'entity-m1-two-batch-proof-v1' });
  const identity: IdentitySource = { snapshot: prepared.collection.snapshot, receipt: prepared.collection.receipt,
    policy: { registerId: 'za-verified-people', origin: 'urn:openpulse', pathPrefix: 'person-archive',
      parserVersion: 'person-identity-archive-v1', maxAgeDays: 7, allowedTypes: ['person'], enabled: true },
    personCollection: prepared.collection, recordId: input.id,
    existing: [{ id: input.id, name: input.name, type: 'person', authorityKeys: [personIdentityKey(input.id)] }] };
  return { observation, connection: buildEvidenceConnection(observation, personIdentityKey(input.id), [identity]) };
}
function validateBatches(a: Batch, b: Batch) {
  requireCondition(a.batch === 'A' && b.batch === 'B' && a.people.length === 5 && b.people.length === 3
    && a.matters.length === 2 && b.matters.length === 1, 'TWO_BATCH_FIXTURE_COUNTS_INVALID');
  requireCondition(a.people.filter(row => row.domain === 'madlanga').length === 3
    && a.people.filter(row => row.domain === 'mp').length === 2
    && a.people.some(row => normalizeEntityName(row.name) === 'andrea johnson'), 'BATCH_A_DOMAIN_CASES_REQUIRED');
  const repeated = b.people.filter(row => a.people.some(previous => previous.id === row.id));
  requireCondition(repeated.length === 1 && new Set([...a.people, ...b.people].map(row => row.id)).size === 7, 'BATCH_IDENTITY_SET_INVALID');
  requireCondition(b.people.filter(row => row.domain === 'new').length === 2, 'BATCH_B_NEW_PEOPLE_REQUIRED');
  const previous = a.people.find(row => row.id === repeated[0].id)!;
  requireCondition(previous.name === repeated[0].name && previous.anchor === repeated[0].anchor
    && previous.roles.length > 0 && repeated[0].roles.some(role => !previous.roles.some(old => old.value === role.value)), 'ADDED_ROLE_CASE_REQUIRED');
  for (const role of previous.roles) requireCondition(repeated[0].roles.some(item => item.value === role.value), 'EARLIER_ROLE_OMITTED_FROM_REPUBLICATION');
  const cross = a.matters.find(row => normalizeMatterReference(row.reference) === normalizeMatterReference(b.matters[0].reference)
    && row.jurisdiction === b.matters[0].jurisdiction && row.record_type === b.matters[0].record_type
    && normalizeEntityName(row.issuing_authority) !== normalizeEntityName(b.matters[0].issuing_authority));
  requireCondition(cross && new Set([...a.matters, ...b.matters].map(row => row.key)).size === 3, 'CROSS_AUTHORITY_MATTER_CASE_REQUIRED');
  return { repeated: repeated[0], previous, cross, omitted: a.people.filter(row => row.id !== repeated[0].id) };
}
function validateMatterSpans(batches: Batch[], sources: Map<string, HeldSource>) {
  const people = batches.flatMap(batch => batch.people);
  for (const input of batches.flatMap(batch => batch.matters)) {
    const referenceSource = held(sources, input.reference_source);
    const reference = spanOf(referenceSource.source.text, input.reference_source);
    const question = /^QUESTION-(\d{1,6})-((?:19|20)\d{2})$/u.exec(normalizeMatterReference(input.reference));
    if (question) {
      // Hansard names the question ("Question 101:"); its year is the sitting's date, not the text.
      const spanNumber = /\bquestion\s*(?:no\.?\s*)?(\d{1,6})\b/iu.exec(reference)?.[1];
      const published = String(referenceSource.row.published_at ?? '');
      requireCondition(spanNumber === question[1] && published.startsWith(question[2]), 'MATTER_REFERENCE_NOT_IN_HELD_SPAN');
    } else {
      requireCondition(normalizeMatterReference(reference).includes(normalizeMatterReference(input.reference)), 'MATTER_REFERENCE_NOT_IN_HELD_SPAN');
    }
    const authority = spanOf(held(sources, input.authority_source).source.text, input.authority_source);
    requireCondition(authority.toLowerCase().includes(input.authority_span_text.toLowerCase()), 'MATTER_AUTHORITY_NOT_IN_HELD_SPAN');
    for (const item of input.participants) {
      const owner = people.find(row => row.id === item.person_id);
      requireCondition(owner && personPhrase(spanOf(held(sources, item.source).source.text, item.source), owner.name), 'PARTICIPANT_NAME_NOT_IN_HELD_SPAN');
    }
  }
}
function tamperedRequest(request: PersonPublicationRequest, change: (archive: PersonIdentityArchive) => void) {
  const payload: Omit<PersonPublicationRequest, 'publicationHash'> & { publicationHash?: string } = structuredClone(request);
  delete payload.publicationHash;
  const archive = JSON.parse(payload.collection.raw) as PersonIdentityArchive;
  change(archive);
  const raw = stableJson(archive), sourceSha256 = sha256(raw);
  const collection = { ...payload.collection, raw, snapshot: { ...payload.collection.snapshot, sourceSha256 },
    receipt: { ...payload.collection.receipt, sourceSha256 } };
  const next = { ...payload, collection };
  return { ...next, publicationHash: sha256(stableJson(next)) };
}
function matterRecord(id: string, input: z.infer<typeof matter>): MatterRecord {
  return { id, explicitReferences: [], participantIds: [], departments: [], topics: [],
    anchors: [{ issuingAuthority: input.issuing_authority, jurisdiction: input.jurisdiction, recordType: input.record_type,
      normalizedReference: normalizeMatterReference(input.reference) }] };
}

export async function main(argv = process.argv.slice(2)) {
  const args = options(argv);
  const result = { version: 'entity-m1-two-batch-proof-v2', verdict: 'FAIL' as 'PASS' | 'FAIL' | 'PLAN',
    target: args.target.kind === 'local' ? 'LOCAL_REPLICA_ONLY' : 'REHEARSAL_DATABASE_ONLY', founder_check: 'pending',
    generatedAt: new Date().toISOString(),
    location: args.target.kind === 'local' ? { container: args.target.container } : { host: REHEARSAL.host, database: REHEARSAL.database },
    checks: [] as Check[], artifacts: {} as Record<string, unknown>,
    limits: [args.target.kind === 'local' ? 'No rehearsal or production database was accessed.'
      : 'Only openpulse_rehearsal was accessed; every transaction refused any other database. Production was not accessed.',
    'No public role interval is inferred; public person profiles retain role:null.',
    'Identity acceptance here is engineering mechanics; founder acceptance is pending.'] };
  const check = async <T>(name: string, work: () => T | Promise<T>, detail?: (value: T) => unknown): Promise<T> => {
    try { const value = await work(); result.checks.push({ name, status: 'PASS', detail: detail ? detail(value) : null }); return value; }
    catch (error) { result.checks.push({ name, status: 'FAIL', detail: safeFailure(error) }); throw error; }
  };
  try {
    if (args.target.kind === 'local') {
      const { container } = args.target, manifestPath = args.manifest!;
      const manifest = manifestSchema.parse(JSON.parse(readFileSync(manifestPath, 'utf8')));
      await check('owned_network_isolated_tmpfs_replica_with_guards_enabled', () => guardReplica(container, manifest), value => value);
      result.artifacts.replicaManifestSha256 = digestFile(manifestPath);
      result.artifacts.dumpSha256 = manifest.dumpSha256;
    } else {
      await check('fixed_rehearsal_database_fresh_with_guards_enabled', () => guardRehearsal(args.target), value => value);
    }
    await check('guard_function_bodies_and_triggers_match_the_migrations', () => guardBodiesMatchMigrations(args.target), value => value);
    const aPath = join(ROOT, '__tests__/fixtures/entity-m1/batch-a.json'), bPath = join(ROOT, '__tests__/fixtures/entity-m1/batch-b.json');
    const a = batchSchema.parse(JSON.parse(readFileSync(aPath, 'utf8'))), b = batchSchema.parse(JSON.parse(readFileSync(bPath, 'utf8')));
    const cases = await check('exact_two_batch_fixture_cases', () => validateBatches(a, b), value => ({
      batchA: a.people.map(row => row.name), batchB: b.people.map(row => row.name), republished: value.repeated.name,
      omittedFromB: value.omitted.map(row => row.name) }));
    result.artifacts.fixtureSha256 = { batchA: digestFile(aPath), batchB: digestFile(bPath) };
    const everyone = [...a.people, ...b.people];
    const captures = await check('captured_response_bytes_checksums_and_text_hashes', () =>
      loadCaptures(everyone.flatMap(row => row.sources)), value => ({ captures: value.size }));
    result.artifacts.captures = [...captures.values()].map(({ meta }) => ({ id: meta.capture_id, finalUrl: meta.final_url, status: meta.status,
      fetchedAt: meta.fetched_at, rawSha256: meta.raw_sha256 }));
    const pointers: HeldPointer[] = [...a.matters, ...b.matters].flatMap(row => [row.reference_source, row.authority_source, ...row.participants.map(item => item.source)])
      .concat([...a.connections, ...b.connections].map(row => row.source));
    const sources = new Map<string, HeldSource>();
    await check('dump_rows_match_fixture_hashes_and_spans', () => {
      for (const pointer of pointers) {
        const key = pointer.table + ':' + pointer.id, value = loadHeld(args.target, pointer);
        if (sources.has(key)) requireCondition(sources.get(key)!.source.sourceSha256 === pointer.sha256, 'CONFLICTING_HELD_SOURCE_POINTER');
        sources.set(key, value);
      }
    }, () => ({ rows: sources.size }));
    const owners = census(args.target);
    const preparedA = await check('batch_a_passes_application_person_archive_guards', () => archiveFor(a, owners, captures, new Map()), value => ({
      publicationHash: value.request.publicationHash, archiveBytes: Buffer.byteLength(value.collection.raw) }));
    await check('batch_b_and_matter_spans_validated_before_any_write', () => {
      archiveFor(b, owners, captures, new Map());
      validateMatterSpans([a, b], sources);
    });
    if (args.command === 'plan') { result.verdict = 'PLAN'; return result; }
    requireCondition(readFileSync(0, 'utf8').trim() === 'yes', 'TYPED_YES_REQUIRED');
    const fresh = sql<number>(args.target, "select count(*)::int from public.entity_publication_receipts where manifest->>'registerId'='za-verified-people'");
    requireCondition(fresh === 0, 'FRESH_REPLICA_REQUIRED');
    const db = { rpc: async (_name: 'publish_person_identities', values: { p_request: PersonPublicationRequest }) => ({
      data: sql<unknown>(args.target, `select public.publish_person_identities(${jsonLiteral(values.p_request)})`, true, true), error: null }) };

    const controls: Array<[string, (archive: PersonIdentityArchive) => void, string]> = [
      ['altered_response_bytes', archive => { archive.people[0].sources[0].raw += ' '; }, 'PERSON_SOURCE_PROOF_REQUIRED'],
      ['plain_http_url', archive => {
        const { source } = archive.people[0].sources[0];
        source.final_url = source.final_url.replace(/^https:/u, 'http:'); source.requested_url = source.final_url;
      }, 'PERSON_SOURCE_PROOF_REQUIRED'],
      ['publisher_outside_guard_list', archive => {
        const { source } = archive.people[0].sources[0];
        source.final_url = 'https://example.org/page'; source.requested_url = source.final_url;
      }, 'PERSON_SOURCE_PROOF_REQUIRED'],
      ['status_other_than_200', archive => {
        (archive.people[0].sources[0].source as { http_status: number }).http_status = 404;
      }, 'PERSON_SOURCE_PROOF_REQUIRED'],
      ['fewer_than_three_sources', archive => {
        archive.people[0].sources = archive.people[0].sources.slice(0, 2);
        archive.people[0].entity.checks = archive.people[0].entity.checks.slice(0, 2);
      }, 'PERSON_RESEARCH_PROOF_REQUIRED'],
    ];
    await check('negative_controls_real_guard_refuses_weakened_evidence_and_changes_nothing', () => {
      const before = fingerprint(args.target), refusals: Record<string, string> = {};
      for (const [name, change, expected] of controls) {
        let refusal = 'ACCEPTED';
        try { sql<unknown>(args.target, `select public.publish_person_identities(${jsonLiteral(tamperedRequest(preparedA.request, change))})`, true, true); }
        catch (error) { refusal = safeFailure(error); }
        requireCondition(refusal === expected, 'GUARD_CONTROL_UNEXPECTED:' + name + ':' + refusal);
        refusals[name] = refusal;
      }
      sameRows(fingerprint(args.target), before, 'REFUSED_PUBLICATION_CHANGED_ROWS');
      return refusals;
    }, value => value);

    const receiptA = await check('publish_batch_a_through_guarded_writer', () => submitPersonPublication(db, preparedA.request), value => value);
    requireCondition(!receiptA.replayed, 'BATCH_A_UNEXPECTED_REPLAY');
    const matterIds = new Map<string, string>();
    await check('store_batch_a_matters_and_source_stated_participants', () => storeMatters(args.target, a, sources, matterIds),
      () => ({ matters: a.matters.map(row => ({ key: row.key, id: matterIds.get(row.key), participants: row.participants.length })) }));
    const lookup = (key: string) => sql<string[]>(args.target, `select coalesce(jsonb_agg(id),'[]'::jsonb) from public.lookup_entity_evidence(array[${literal(key)}],50,null)`, false, true);
    const peopleById = new Map(everyone.map(row => [row.id, row]));
    // Connections are stored per batch, each built against the publication current at that point, so the
    // B publication and the B replay both run with A's evidence already in place (review finding 9).
    const storeConnectionBatch = (entries: Batch['connections'], preparedFor: (id: string) => Prepared, expectInserted: boolean) => {
      const built = entries.map(entry => ({ entry, ...makeConnection(peopleById.get(entry.person_id)!,
        preparedFor(entry.person_id), held(sources, entry.source), entry.source) }));
      const staged = sql<{ inserted: number; unchanged: number }>(args.target,
        `select public.stage_entity_discovery_observations(${jsonLiteral(built.map(row => row.observation))})`, true, true);
      const stored = sql<{ inserted: number; unchanged: number }>(args.target,
        `select public.store_evidence_connections(${jsonLiteral(built.map(row => row.connection))})`, true, true);
      if (expectInserted) {
        requireCondition(staged.inserted === built.length, 'PROOF_OBSERVATIONS_NOT_INSERTED');
        requireCondition(stored.inserted === built.length, 'PROOF_CONNECTIONS_NOT_INSERTED');
      } else {
        requireCondition(staged.inserted === 0 && stored.inserted === 0, 'CONNECTION_REPLAY_INSERTED_ROWS');
      }
      for (const row of built) requireCondition(lookup(row.connection.identityKey).includes(row.connection.id), 'CONNECTION_NOT_READABLE_AFTER_STORE:' + row.connection.name);
      return built;
    };
    const connectionDetail = (value: ReturnType<typeof storeConnectionBatch>) => value.map(row => ({ id: row.connection.id, person: row.connection.name,
      sourceIdentity: row.connection.sourceIdentity, sourceRecordId: row.connection.sourceRecordId, allocationReason: row.connection.allocationReason }));
    const connectionsA = await check('store_batch_a_connections_through_existing_validators',
      () => storeConnectionBatch(a.connections, () => preparedA, true), connectionDetail);
    await check('every_batch_a_identity_readable_exactly_once', () => {
      const rows = readable(args.target);
      sameRows(rows.map(row => row.owner.id).sort(), a.people.map(row => row.id).sort(), 'BATCH_A_READABLE_IDENTITIES_CHANGED');
      return rows.length;
    }, value => ({ readable: value }));
    const historicalA = history(args.target, cases.repeated.id);
    const preparedB = await check('prepare_batch_b_against_current_census_and_revisions', () => archiveFor(b, census(args.target), captures,
      new Map([[cases.repeated.id, receiptA.publicationRevision]])), value => ({ publicationHash: value.request.publicationHash, archiveBytes: Buffer.byteLength(value.collection.raw) }));
    await check('public_person_profiles_keep_role_null', () => {
      requireCondition([...personCollectionProfiles(preparedA.collection), ...personCollectionProfiles(preparedB.collection)]
        .every(profile => profile.role === null), 'PUBLIC_ROLE_INTERVAL_INFERRED');
    });
    const receiptB = await check('publish_batch_b_through_guarded_writer', () => submitPersonPublication(db, preparedB.request), value => value);
    requireCondition(!receiptB.replayed && BigInt(receiptB.publicationRevision) > BigInt(receiptA.publicationRevision), 'BATCH_B_REVISION_INVALID');
    await check('store_batch_b_matter_with_other_issuing_authority', () => storeMatters(args.target, b, sources, matterIds));

    const preparedForB = (id: string) => b.people.some(row => row.id === id) ? preparedB : preparedA;
    const connectionsB = await check('store_batch_b_connections_through_existing_validators',
      () => storeConnectionBatch(b.connections, preparedForB, true), connectionDetail);
    await check('batch_a_connections_still_readable_after_batch_b', () => {
      for (const row of connectionsA) requireCondition(lookup(row.connection.identityKey).includes(row.connection.id), 'BATCH_A_CONNECTION_HIDDEN_BY_B:' + row.connection.name);
      return connectionsA.length;
    }, value => ({ connections: value }));
    const expectedIds = [...new Set(everyone.map(row => row.id))].sort();
    await check('every_identity_from_a_and_b_readable_exactly_once', () => {
      const rows = readable(args.target);
      sameRows(rows.map(row => row.owner.id).sort(), expectedIds, 'CUMULATIVE_IDENTITIES_CHANGED');
      requireCondition(new Set(rows.map(row => row.identity_key)).size === rows.length && rows.length === 7, 'CUMULATIVE_IDENTITY_DUPLICATED');
      for (const row of everyone) requireCondition(nameLookup(args.target, row.name).length === 1, 'NAME_LOOKUP_NOT_EXACTLY_ONE:' + row.name);
      return rows;
    }, rows => rows.map(row => ({ id: row.owner.id, name: row.owner.name, publicationRevision: row.publication_revision })));
    await check('batch_a_people_omitted_from_b_stay_on_their_batch_a_publication', () => {
      const rows = readable(args.target);
      for (const row of cases.omitted) {
        const owner = rows.find(item => item.owner.id === row.id);
        requireCondition(owner && owner.publication_revision === receiptA.publicationRevision, 'OMITTED_PERSON_REVISION_CHANGED');
      }
      return cases.omitted.length;
    }, value => ({ omitted: value, revision: receiptA.publicationRevision }));
    await check('republished_person_one_canonical_id_both_office_claims_in_receipt_and_binding_history', () => {
      const current = history(args.target, cases.repeated.id);
      requireCondition(current.length === 2 && current.some(row => row.publicationHash === receiptA.publicationHash)
        && current.some(row => row.publicationHash === receiptB.publicationHash), 'PUBLICATION_HISTORY_INCOMPLETE');
      for (const old of historicalA) sameRows(current.find(row => row.publicationHash === old.publicationHash), old, 'EARLIER_PUBLICATION_HISTORY_CHANGED');
      const offices = (hash: string) => current.find(row => row.publicationHash === hash)!.claims.filter(claim => claim.kind === 'office');
      const inA = offices(receiptA.publicationHash), inB = offices(receiptB.publicationHash);
      requireCondition(inA.length === cases.previous.roles.length && inB.length === cases.repeated.roles.length && inB.length > inA.length, 'OFFICE_CLAIM_COUNT_MISMATCH');
      for (const role of cases.previous.roles) requireCondition(inA.some(claim => claim.value === role.value) && inB.some(claim => claim.value === role.value), 'EARLIER_OFFICE_CLAIM_LOST');
      for (const role of cases.repeated.roles) requireCondition(inB.some(claim => claim.value === role.value && claim.source_ids.includes(role.capture_id)), 'ADDED_OFFICE_CLAIM_NOT_SOURCE_BACKED');
      const binding = sql<{ bindings: number; entities: number; entityId: string; versions: number }>(args.target, `select jsonb_build_object(
        'bindings',(select count(*) from public.entity_authority_bindings where identity_key=${literal(personIdentityKey(cases.repeated.id))}),
        'entities',(select count(*) from public.entities where type='person' and public.entity_connection_name(name)=${literal(normalizeEntityName(cases.repeated.name))}),
        'entityId',(select entity_id from public.entity_authority_bindings where identity_key=${literal(personIdentityKey(cases.repeated.id))}),
        'versions',(select count(*) from public.entity_publication_binding_versions where identity_key=${literal(personIdentityKey(cases.repeated.id))}))`, false, true);
      requireCondition(binding.bindings === 1 && binding.entities === 1 && binding.entityId === cases.repeated.id && binding.versions === 2, 'REPUBLISHED_PERSON_NOT_ONE_CANONICAL_ID');
      result.artifacts.publicationHistory = current.map(({ claims, ...row }) => ({ ...row, officeClaims: claims.filter(claim => claim.kind === 'office').map(claim => ({ value: claim.value, sourceIds: claim.source_ids })) }));
      return { person: cases.repeated.name, canonicalId: binding.entityId, binding, officeClaimsA: inA.map(claim => claim.value), officeClaimsB: inB.map(claim => claim.value) };
    }, value => value);
    await check('cross_authority_matter_stays_separate', () => {
      const firstId = matterIds.get(cases.cross.key)!, secondId = matterIds.get(b.matters[0].key)!;
      requireCondition(firstId !== secondId, 'CROSS_AUTHORITY_MATTER_MERGED');
      const relation = classifyMatterPair(matterRecord(firstId, cases.cross), matterRecord(secondId, b.matters[0]));
      requireCondition(relation.relation === 'distinct', 'CROSS_AUTHORITY_MATTER_NOT_DISTINCT');
      const anchors = sql<Array<{ entity_id: string; issuing_authority: string; normalized_reference: string }>>(args.target,
        `select coalesce(jsonb_agg(jsonb_build_object('entity_id',entity_id,'issuing_authority',issuing_authority,'normalized_reference',normalized_reference) order by issuing_authority),'[]'::jsonb)
         from public.entity_matter_anchors where normalized_reference=${literal(normalizeMatterReference(b.matters[0].reference))}`, false, true);
      requireCondition(anchors.length === 2 && anchors[0].entity_id !== anchors[1].entity_id, 'CROSS_AUTHORITY_ANCHORS_INVALID');
      // The same anchor under the same authority must be refused, or the separation above proves nothing.
      let refusal = '';
      try { sql<string>(args.target, `select to_jsonb(public.store_matter(${jsonLiteral(matterPayload({ ...cases.cross, participants: [] }, sources))}))`, true, true); }
      catch (error) { refusal = safeFailure(error); }
      requireCondition(refusal === 'MATTER_ANCHOR_OWNED', 'SAME_AUTHORITY_ANCHOR_NOT_REFUSED:' + refusal);
      return { relation, anchors, sameAuthorityControl: refusal };
    }, value => value);
    await check('frozen_batch_b_replay_inserts_nothing_and_changes_no_rows', async () => {
      const before = fingerprint(args.target), sequence = revisionSequence(args.target);
      const replay = await submitPersonPublication(db, preparedB.request);
      storeMatters(args.target, b, sources, matterIds);
      storeConnectionBatch(b.connections, preparedForB, false);
      requireCondition(replay.replayed && replay.publicationRevision === receiptB.publicationRevision, 'PERSON_REPLAY_RECEIPT_INVALID');
      sameRows(fingerprint(args.target), before, 'REPLAY_CHANGED_ROWS');
      sameRows(revisionSequence(args.target), sequence, 'REPLAY_CONSUMED_A_REVISION');
      result.artifacts.replayFingerprintSha256 = sha256(stableJson(before));
      return { replayed: replay.replayed, publicationRevision: replay.publicationRevision, tablesCompared: Object.keys(before).length,
        rowCounts: Object.fromEntries(Object.entries(before).map(([name, value]) => [name, value.count])) };
    }, value => value);

    const connections = [...connectionsA, ...connectionsB];
    await check('dependency_records_exist_for_every_link', () => {
      const gaps = sql<unknown[]>(args.target, "select coalesce(jsonb_agg(to_jsonb(m)),'[]'::jsonb) from public.entity_links_missing_dependencies m", false, true);
      requireCondition(gaps.length === 0, 'LINK_DEPENDENCIES_MISSING');
      const counts = sql<{ bindings: number; connections: number; participants: number; dependencies: number }>(args.target, `select jsonb_build_object(
        'bindings',(select count(*) from public.entity_authority_bindings where register_id='za-verified-people'),
        'connections',(select count(*) from public.entity_evidence_connections),
        'participants',(select count(*) from public.entity_matter_participants),
        'dependencies',(select count(*) from public.entity_dependencies))`, false, true);
      requireCondition(counts.bindings === 7 && counts.connections === connections.length
        && counts.participants === [...a.matters, ...b.matters].flatMap(row => row.participants).length && counts.dependencies > 0, 'DEPENDENCY_CHECK_VACUOUS');
      return { missing: gaps.length, ...counts };
    }, value => value);

    const correction = await check('build_real_dependant_for_the_retracted_connection', () => {
      // Task 4's writers record what a connection depends on, not what depends on a connection. A real witness
      // record cites the same source row as this connection, so I record that dependency through the public grant.
      const entry = a.matters.flatMap(input => input.participants.map(item => ({ input, item })))
        .map(row => ({ ...row, built: connections.find(built => built.entry.person_id === row.item.person_id && built.entry.source.id === row.item.source.id) }))
        .find(row => row.built);
      requireCondition(entry?.built, 'CORRECTION_DEPENDENT_CASE_REQUIRED');
      const dependentId = sql<string>(args.target, `select to_jsonb(public.entity_matter_participant_key(${literal(matterIds.get(entry.input.key)!)}::uuid,
        ${literal(entry.item.person_id)}::uuid,${literal(entry.item.role)},${literal(entry.item.source.id)}))`, false, true);
      const exists = sql<number>(args.target, `select count(*)::int from public.entity_matter_participants where public.entity_matter_participant_key(matter_id,entity_id,role,source_record_id)=${literal(dependentId)}`, false, true);
      requireCondition(exists === 1, 'CORRECTION_DEPENDENT_ROW_MISSING');
      const dependantsBefore = sql<number>(args.target, `select count(*)::int from public.entity_dependents('evidence_connection',${literal(entry.built.connection.id)})`, false, true);
      requireCondition(dependantsBefore === 0, 'CONNECTION_ALREADY_HAS_DEPENDANTS');
      const added = sql<number>(args.target, `with added as (insert into public.entity_dependencies(dependent_kind,dependent_id,depends_on_kind,depends_on_id)
        values('matter_participant',${literal(dependentId)},'evidence_connection',${literal(entry.built.connection.id)}) returning 1)
        select count(*)::int from added`, true, true);
      requireCondition(added === 1, 'CORRECTION_DEPENDENT_NOT_RECORDED');
      return { connection: entry.built.connection, dependentId, person: peopleById.get(entry.item.person_id)!.name, dependantsBefore };
    }, value => ({ connectionId: value.connection.id, person: value.person, dependentKind: 'matter_participant', dependentId: value.dependentId,
      dependantsBeforeRecordingIt: value.dependantsBefore }));
    const queryContext = (entityId: string) => sql<Array<{ id: string }>>(args.target, `select public.load_entity_query_context_v2(array[]::text[],array[]::text[],array[]::text[],array[${literal(entityId)}])->'evidence'`, false, true).map(row => row.id);
    await check('retraction_keeps_rows_queues_exact_dependants_and_withdraws_lookup', () => {
      const id = correction.connection.id, key = correction.connection.identityKey;
      const entityId = everyone.find(row => personIdentityKey(row.id) === key)!.id;
      const other = connections.find(row => row.connection.identityKey !== key)!.connection;
      requireCondition(lookup(key).includes(id), 'CONNECTION_NOT_READABLE_BEFORE_RETRACTION');
      requireCondition(queryContext(entityId).includes(id), 'CONNECTION_NOT_IN_QUERY_CONTEXT_BEFORE_RETRACTION');
      const before = fingerprint(args.target);
      const dependants = sql<Array<{ dependent_kind: string; dependent_id: string; depth: number }>>(args.target,
        `select coalesce(jsonb_agg(to_jsonb(d) order by dependent_kind,dependent_id),'[]'::jsonb) from public.entity_dependents('evidence_connection',${literal(id)}) d`, false, true);
      requireCondition(dependants.length > 0 && dependants.some(row => row.dependent_id === correction.dependentId), 'CORRECTION_DEPENDANTS_MISSING');
      const queued = sql<number>(args.target, `select to_jsonb(public.retract_evidence_connection(${literal(id)},'local two-batch source correction demonstration'))`, true, true);
      const queue = sql<Array<{ dependent_kind: string; dependent_id: string; reason: string }>>(args.target,
        `select coalesce(jsonb_agg(jsonb_build_object('dependent_kind',dependent_kind,'dependent_id',dependent_id,'reason',reason)
          order by dependent_kind,dependent_id),'[]'::jsonb) from public.entity_reevaluation_queue
          where triggered_by_kind='evidence_connection' and triggered_by_id=${literal(id)} and resolved_at is null`, false, true);
      sameRows(queue.map(({ dependent_kind, dependent_id }) => ({ dependent_kind, dependent_id })),
        dependants.map(({ dependent_kind, dependent_id }) => ({ dependent_kind, dependent_id })), 'CORRECTION_QUEUE_SET_MISMATCH');
      requireCondition(queued === dependants.length && queue.every(row => row.reason.startsWith('needs_reevaluation:')), 'CORRECTION_QUEUE_REASON_OR_COUNT_MISMATCH');
      const after = fingerprint(args.target);
      for (const name of Object.keys(before).filter(name => !['entity_reevaluation_queue', 'entity_evidence_retractions'].includes(name))) {
        sameRows(after[name], before[name], 'CORRECTION_CHANGED_OR_REASSIGNED_RETAINED_ROWS');
      }
      requireCondition(after.entity_evidence_retractions.count === before.entity_evidence_retractions.count + 1, 'RETRACTION_MARKER_MISSING');
      const retained = sql<number>(args.target, `select count(*)::int from public.entity_evidence_connections where id=${literal(id)}`, false, true);
      requireCondition(retained === 1, 'RETRACTED_CONNECTION_ROW_NOT_RETAINED');
      requireCondition(!lookup(key).includes(id), 'RETRACTED_CONNECTION_STILL_IN_LOOKUP');
      requireCondition(!queryContext(entityId).includes(id), 'RETRACTED_CONNECTION_STILL_IN_QUERY_CONTEXT');
      requireCondition(lookup(other.identityKey).includes(other.id), 'RETRACTION_REMOVED_ANOTHER_PERSONS_EVIDENCE');
      requireCondition(readable(args.target).some(row => row.owner.id === entityId), 'RETRACTION_HID_THE_IDENTITY');
      requireCondition(sql<number>(args.target, `select to_jsonb(public.retract_evidence_connection(${literal(id)},'second call'))`, true, true) === 0, 'REPEAT_RETRACTION_QUEUED_AGAIN');
      const value = { connectionId: id, dependants, queued, queue, tablesUnchanged: Object.keys(before).length - 2,
        retainedConnectionsSha256: before.entity_evidence_connections.sha256, unchangedEntitiesSha256: before.entities.sha256 };
      result.artifacts.correction = value;
      return value;
    }, value => value);
    await check('dependency_gap_view_still_empty_after_correction', () => {
      const missing = sql<number>(args.target, 'select count(*)::int from public.entity_links_missing_dependencies', false, true);
      requireCondition(missing === 0, 'LINK_DEPENDENCIES_MISSING');
      return missing;
    }, value => ({ missing: value }));

    // Measured for review; these are not pass conditions.
    const republishedKey = personIdentityKey(cases.repeated.id), sourceRow = correction.connection.sourceRecordId.split(':')[0];
    result.artifacts.observations = sql<Record<string, unknown>>(args.target, `select jsonb_build_object(
      'republishedBindingPublicationDependencies',(select jsonb_agg(depends_on_id order by depends_on_id) from public.entity_dependencies
        where dependent_kind='authority_binding' and dependent_id=${literal(republishedKey)} and depends_on_kind='publication'),
      'republishedBindingVersions',(select jsonb_agg(version_id order by version_id) from public.entity_publication_binding_versions where identity_key=${literal(republishedKey)}),
      'dependantsOfBareSourceKey',(select coalesce(jsonb_agg(jsonb_build_object('kind',dependent_kind,'id',dependent_id)),'[]'::jsonb)
        from public.entity_dependents('source_record',${literal('articles:' + sourceRow)})),
      'dependantsOfConnectionSourceKey',(select coalesce(jsonb_agg(jsonb_build_object('kind',dependent_kind,'id',dependent_id)),'[]'::jsonb)
        from public.entity_dependents('source_record',${literal('articles:' + correction.connection.sourceRecordId)})),
      'registerVersionBytes',(select jsonb_object_agg(id,octet_length(collection::text)) from public.entity_register_versions))`, false, true);
    result.artifacts.receipts = { batchA: receiptA, batchB: receiptB };
    result.artifacts.matterIds = Object.fromEntries(matterIds);
    result.verdict = result.checks.every(row => row.status === 'PASS') ? 'PASS' : 'FAIL';
  } catch (error) {
    result.checks.push({ name: 'strict_verdict', status: 'FAIL', detail: safeFailure(error) });
    result.verdict = 'FAIL';
    process.exitCode = 1;
  } finally {
    const temporary = args.out + '.tmp-' + process.pid;
    writeFileSync(temporary, JSON.stringify(result, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    renameSync(temporary, args.out);
    console.log(JSON.stringify({ verdict: result.verdict, checks: result.checks.map(({ name, status }) => ({ name, status })),
      failure: result.checks.filter(row => row.status === 'FAIL').map(row => row.detail),
      resultSha256: digestFile(args.out), founder_check: result.founder_check }));
  }
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => { console.error(safeFailure(error)); process.exitCode = 1; });
}
