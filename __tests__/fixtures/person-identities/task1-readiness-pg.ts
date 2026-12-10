import { execFileSync, spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { readFileSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { createClient } from '@supabase/supabase-js';
import { z } from 'zod';
import { sha256, stableJson } from '@/lib/entities/discovery';
import { assessRetainedPersonEvidence } from '@/lib/entities/person-research';
import { preparePersonIdentityArchive, personIdentityKey, type PersonCanonical } from '@/lib/entities/person-identity';
import { buildPersonCollection } from '@/lib/entities/connectors/people';
import { preparePersonPublication, submitPersonPublication } from '@/lib/entities/person-publication';
import { captureManifestSchema, implementationHash, prepareInstitutionSourceArchive,
  type CanonicalEntity } from '@/lib/entities/non-parliament-evidence';
import { buildInstitutionRegisterCollection, institutionCollectionIdentities } from '@/lib/entities/connectors/institutions';
import { prepareOrganizationArchive, type OrganizationCapture } from '@/lib/entities/organization-source';
import { buildOrganizationCollection, organizationCollectionIdentities, projectOrganizationSource, ORGANIZATION_POLICY } from '@/lib/entities/connectors/organizations';
import { publishInstitutions } from '@/lib/entities/institution-publication';
import { publishOrganizations } from '@/lib/entities/organization-publication';
import { createEntityEvidenceRepository } from '@/lib/entities/repository';
import { createConnectionRepository } from '@/lib/entities/connection-repository';
import { createRequestConnectionRepository } from '@/lib/entities/request-connection-repository';
import { loadVerifiedEntityEvidence } from '@/lib/entities/evidence';
import { createPublishedCorpusConnector } from '@/lib/entities/published-corpus-connections';
import type { ObservationSource } from '@/lib/entities/surface-observations';
import { personIdentityFixture } from './cases';
import type { IdentitySource } from '@/lib/entities/evidence';
import { PersonReadUnavailableError } from '@/lib/entities/person-readiness';
import { loadQueryEntityEvidenceResult, searchDirectoryProfiles as searchRuntimeDirectoryProfiles,
  searchDirectoryProfilesResult as searchRuntimeDirectoryProfilesResult, startQueryEntityEvidence } from '@/lib/entities/runtime';

const CONTAINER = process.env.PERSON_TASK1_BOUNDARY_TEST_CONTAINER ?? 'openpulse-entity-task1-bounded-pg-20261019';
const DATABASE = 'task1_bounded_fresh_20261019';
const ORIGIN = 'https://task1-structural.invalid';
const EVIDENCE_DIRECTORY = process.env.PERSON_TASK1_BOUNDARY_EVIDENCE_DIR
  ?? '/home/lunga/openpulse-evidence/phase37-task1-bounded-correction-20261019';
const docker = ['--host', 'unix:///var/run/docker.sock'];
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const row = z.record(z.string(), z.unknown());
const rows = z.array(row);
const WRITERS = new Set(['publish_institution_correction', 'publish_organization_identities',
  'publish_person_identities', 'stage_entity_discovery_observations', 'store_evidence_connections']);
const SCALARS = new Set([...WRITERS, 'person_publication_readiness', 'list_readable_person_identities',
  'person_publication_readiness_status', 'person_publication_register_diagnostics',
  'list_published_person_identities', 'load_entity_query_context_v2', 'load_entity_query_context',
  'load_nonperson_entity_query_context_v2', 'load_person_entity_query_context_v2',
  'find_person_entity_register_names_result', 'search_person_entity_directory_result', 'lookup_person_entity_evidence_result']);
const READERS = new Set([...SCALARS, 'find_entity_register_names', 'find_entity_canonical_identities',
  'search_entity_directory', 'lookup_entity_evidence', 'find_nonperson_entity_register_names',
  'find_person_entity_register_names', 'search_nonperson_entity_directory', 'search_person_entity_directory',
  'lookup_nonperson_entity_evidence', 'lookup_person_entity_evidence']);
const TABLES = new Set(['entities', 'articles', 'pmg_content', 'knowledge_chunks', 'entity_register_versions',
  'entity_register_heads', 'entity_register_names', 'entity_authority_bindings', 'entity_evidence_connections',
  'entity_discovery_observations', 'entity_publication_receipts', 'entity_publication_binding_versions']);
const PREREQUISITES = ['20261011235649_entity_discovery_internal_staging.sql', '20261012053121_entity_register_evidence.sql',
  '20261012124548_entity_discovery_scan_progress.sql', '20261012125855_entity_directory_name_search.sql',
  '20261013120000_entity_connections.sql', '20261013150000_entity_publication.sql',
  '20261015120000_institution_register_publication.sql', '20261016074836_organization_identity_publication.sql',
  '20261016134433_entity_query_context.sql', '20261016135314_entity_connection_refresh_replay.sql',
  '20261016135804_entity_observation_metadata_version.sql', '20261016141629_verified_entity_categories.sql',
  '20261016184335_entity_query_cached_archives.sql', '20261016191209_entity_scan_capacity.sql',
  '20261016194140_entity_preview_read_budget.sql'];
const Y_ID = 'a9300000-0000-4000-8000-000000000001';
const Z_ID = 'b9300000-0000-4000-8000-000000000001';
const X_ID = 'e9300000-0000-4000-8000-000000000001';
const L_ID = 'e9300000-0000-4000-8000-000000000002';
const DAY = 86400000;

export interface Task1ReadinessPgConfig {
  authorization: 'fresh-structural-scenarios';
  approvedMigrationSha256: string;
  outputName: string;
  databaseName?: 'task1_bounded_fresh_20261019' | 'task1_bounded_head_control_20261019';
  /** Schema application is a separate root-authorised call, never a side effect of construction. */
  applyReviewedSchema?: boolean;
  /** Actual async psql processes let runtime deadlines run without synchronous transport blocking. */
  asynchronousReadQueries?: boolean;
}
interface SqlFailure { code: string; message: string }
interface SqlTrace { readOnly: boolean; sql: string; role: 'postgres' | 'service_role'; error?: SqlFailure }
interface Check { name: string; query?: string; expected: unknown; actual: unknown; result: 'PASS' | 'FAIL' }
interface Control { canonicalId: string; identityKey: string; name: string; aliases: string[] }
interface Capture { label: string; serialization: string; sha256: string; value: unknown }

class PgFailure extends Error {
  constructor(readonly detail: SqlFailure) { super(detail.message); }
}
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function literal(value: string): string { return "'" + value.replace(/'/gu, "''") + "'"; }
function json(value: unknown): string { return literal(JSON.stringify(value)) + '::jsonb'; }
function encode(value: unknown): string {
  if (value === null) return 'NULL';
  if (Array.isArray(value) && value.every((entry): entry is string => typeof entry === 'string')) {
    return 'ARRAY[' + value.map(literal).join(',') + ']::text[]';
  }
  if (typeof value === 'string') return literal(value);
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  if (record(value) || Array.isArray(value)) return json(value);
  throw new Error('UNSUPPORTED_STRUCTURAL_SQL_ARGUMENT');
}
function pgFailure(error: unknown): SqlFailure {
  const stderr = record(error) && typeof error.stderr === 'string' ? error.stderr : '';
  const message = stderr.trim() || (error instanceof Error ? error.message : 'STRUCTURAL_SQL_FAILURE');
  return { code: /ERROR:\s+([A-Z0-9]{5}):/u.exec(message)?.[1] ?? 'LOCAL_SQL_FAILURE', message };
}
const delay = (milliseconds: number) => new Promise<void>(done => setTimeout(done, milliseconds));

/** Construction is read-only. The root creates the fresh container and named database separately. */
export async function createTask1ReadinessPgTransport(config: Task1ReadinessPgConfig) {
  if (config.authorization !== 'fresh-structural-scenarios') throw new Error('FRESH_STRUCTURAL_AUTHORIZATION_REQUIRED');
  digest.parse(config.approvedMigrationSha256);
  if (config.approvedMigrationSha256 === '210c2a77c5b48c80ec4da049903a010d8de175ad83a5e3711c10659ead4ee051') {
    throw new Error('REJECTED_PERSON_MIGRATION_FORBIDDEN');
  }
  const database = config.databaseName ?? DATABASE;
  if (![DATABASE, 'task1_bounded_head_control_20261019'].includes(database)) throw new Error('FRESH_BOUNDED_DATABASE_REQUIRED');
  if (!/^openpulse-entity-task1-bounded-[a-z0-9-]+$/u.test(CONTAINER)) throw new Error('FRESH_BOUNDED_CONTAINER_REQUIRED');
  const inspected: unknown = JSON.parse(execFileSync('/usr/bin/docker', [...docker, 'inspect', CONTAINER], { encoding: 'utf8' }));
  const inspection = z.array(z.object({ Name: z.literal('/' + CONTAINER), State: z.object({ Running: z.literal(true) }),
    HostConfig: z.object({ NetworkMode: z.literal('none'), Binds: z.array(z.string()).nullable(),
      PortBindings: row.nullable() }), Mounts: z.array(z.object({ Type: z.string(), Name: z.string().optional() })),
    Config: z.object({ Labels: z.record(z.string(), z.string()) }) })).length(1).parse(inspected)[0];
  if (inspection.HostConfig.Binds?.length || Object.keys(inspection.HostConfig.PortBindings ?? {}).length
    || inspection.Config.Labels['openpulse.phase37-readiness-fresh'] !== 'true'
    || inspection.Mounts.some(mount => !['tmpfs', 'volume'].includes(mount.Type))) throw new Error('FRESH_NETWORKLESS_STRUCTURAL_CONTAINER_REQUIRED');
  for (const mount of inspection.Mounts.filter(item => item.Type === 'volume')) {
    if (!mount.Name) throw new Error('NAMED_EXCLUSIVE_FRESH_VOLUME_REQUIRED');
    const consumers = execFileSync('/usr/bin/docker', [...docker, 'ps', '-aq', '--filter', 'volume=' + mount.Name], { encoding: 'utf8' }).trim().split('\n');
    const ownId = execFileSync('/usr/bin/docker', [...docker, 'inspect', '--format', '{{.Id}}', CONTAINER], { encoding: 'utf8' }).trim();
    if (consumers.length !== 1 || !ownId.startsWith(consumers[0])) throw new Error('STRUCTURAL_VOLUME_NOT_EXCLUSIVE');
  }
  const psql = [...docker, 'exec', '-i', CONTAINER, 'psql', '-X', '-qAt', '-U', 'postgres', '-d', database,
    '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=verbose'];
  const deadline = Date.now() + 45000;
  let ready = false;
  while (Date.now() < deadline) {
    try {
      const pid1 = execFileSync('/usr/bin/docker', [...docker, 'exec', CONTAINER, 'cat', '/proc/1/comm'], { encoding: 'utf8' }).trim();
      if (pid1 === 'postgres') {
        const result = execFileSync('/usr/bin/docker', psql, { input: 'select current_database(),1;', encoding: 'utf8' }).trim();
        if (result === database + '|1') { ready = true; break; }
      }
    } catch { /* Initialization may still be replacing its temporary server; no roles are created here. */ }
    await delay(250);
  }
  if (!ready) throw new Error('FINAL_PID1_POSTGRES_AND_QUERY_REQUIRED_BEFORE_SETUP');
  const trace: SqlTrace[] = [];
  function execute(sql: string, readOnly: boolean, role: SqlTrace['role'] = 'service_role'): string {
    const entry: SqlTrace = { sql, readOnly, role }; trace.push(entry);
    const input = (readOnly ? 'BEGIN READ ONLY;' : 'BEGIN;') + (role === 'service_role' ? 'SET LOCAL ROLE service_role;' : '') + sql + ';' + (readOnly ? 'ROLLBACK;' : 'COMMIT;');
    try { return execFileSync('/usr/bin/docker', psql, { input, encoding: 'utf8', maxBuffer: 64000000 }).trim(); }
    catch (error) { entry.error = pgFailure(error); throw new PgFailure(entry.error); }
  }
  const read = (sql: string, role: SqlTrace['role'] = 'service_role'): unknown => JSON.parse(execute(sql, true, role)) as unknown;
  const write = (sql: string) => execute(sql, false, 'postgres');
  const pendingReads = new Set<Promise<string>>();
  let readSession: ChildProcessWithoutNullStreams | null = null;
  let readSessionClosing = false;
  let readSequence = 0;
  let readQueue: Promise<unknown> = Promise.resolve();
  let activeRead: { token: string; stdout: string; stderr: string; entry: SqlTrace;
    resolve: (value: string) => void; reject: (error: PgFailure) => void } | null = null;
  function ensureReadSession(): ChildProcessWithoutNullStreams {
    if (readSessionClosing) throw new PgFailure({ code: 'LOCAL_SQL_FAILURE', message: 'LOCAL_READ_SESSION_CLOSED' });
    if (readSession) return readSession;
    const child = spawn('/usr/bin/docker', [...psql, '-v', 'ON_ERROR_STOP=0'], { stdio: 'pipe' });
    readSession = child;
    child.stdout.on('data', (chunk: Buffer) => {
      if (!activeRead) return;
      activeRead.stdout += chunk.toString();
      const marker = activeRead.token + '\n';
      const index = activeRead.stdout.indexOf(marker);
      if (index < 0) return;
      const finished = activeRead; activeRead = null;
      const error = /ERROR:\s+([A-Z0-9]{5}):/u.exec(finished.stderr);
      if (error) {
        finished.entry.error = { code: error[1], message: finished.stderr.trim() };
        finished.reject(new PgFailure(finished.entry.error));
      } else finished.resolve(finished.stdout.slice(0, index).trim());
    });
    child.stderr.on('data', (chunk: Buffer) => { if (activeRead) activeRead.stderr += chunk.toString(); });
    const failed = (message: string) => {
      if (activeRead) {
        activeRead.entry.error = { code: 'LOCAL_SQL_FAILURE', message };
        activeRead.reject(new PgFailure(activeRead.entry.error)); activeRead = null;
      }
      readSession = null;
    };
    child.on('error', error => failed(error.message));
    child.stdin.on('error', error => failed(error.message));
    child.on('close', code => {
      if (code !== 0 || activeRead) { failed('PERSISTENT_LOCAL_PSQL_CLOSED:' + code); }
      readSession = null;
    });
    return child;
  }
  function executeAsyncRead(sql: string): Promise<string> {
    const entry: SqlTrace = { sql, readOnly: true, role: 'service_role' }; trace.push(entry);
    const work = readQueue.then(() => new Promise<string>((resolveRead, rejectRead) => {
      const child = ensureReadSession();
      const token = '__OPENPULSE_LOCAL_QUERY_DONE_' + (++readSequence) + '__';
      activeRead = { token, stdout: '', stderr: '', entry, resolve: resolveRead, reject: rejectRead };
      child.stdin.write('BEGIN READ ONLY;SET LOCAL ROLE service_role;' + sql + ';ROLLBACK;\n\\echo ' + token + '\n');
    }));
    readQueue = work.then(() => undefined, () => undefined);
    pendingReads.add(work);
    work.finally(() => pendingReads.delete(work)).catch(() => undefined);
    return work;
  }
  const fetcher: typeof fetch = async (input, init) => {
    if (init?.signal?.aborted) throw init.signal.reason;
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin !== ORIGIN || !url.pathname.startsWith('/rest/v1/')) throw new Error('STRUCTURAL_EXTERNAL_FETCH_FORBIDDEN');
    const name = url.pathname.split('/').at(-1) ?? '', method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    try {
      let value: unknown;
      if (url.pathname.includes('/rpc/')) {
        if (method !== 'POST' || !READERS.has(name)) throw new Error('UNEXPECTED_STRUCTURAL_RPC:' + name);
        const body: unknown = JSON.parse(String(init?.body ?? '{}'));
        if (!record(body)) throw new Error('INVALID_STRUCTURAL_RPC_ARGUMENTS');
        const args = Object.entries(body).map(([key, item]) => {
          if (!/^p_[a-z_]+$/u.test(key)) throw new Error('INVALID_STRUCTURAL_RPC_PARAMETER');
          return key + ' => ' + encode(item);
        }).join(',');
        const sql = SCALARS.has(name) ? `select to_jsonb(public.${name}(${args}))`
          : `select coalesce(jsonb_agg(r),'[]'::jsonb) from public.${name}(${args}) r`;
        value = JSON.parse(config.asynchronousReadQueries && !WRITERS.has(name)
          ? await executeAsyncRead(sql) : execute(sql, !WRITERS.has(name))) as unknown;
      } else {
        if (method !== 'GET' || !TABLES.has(name)) throw new Error('UNEXPECTED_STRUCTURAL_TABLE:' + name);
        const selected = (url.searchParams.get('select') ?? '*').replace(/\s/gu, '');
        if (!/^(\*|[a-z_]+(?:,[a-z_]+)*)$/u.test(selected)) throw new Error('INVALID_STRUCTURAL_SELECTION');
        const conditions: string[] = [];
        for (const [column, expression] of url.searchParams) {
          if (['select', 'limit', 'offset', 'order'].includes(column)) continue;
          if (!/^[a-z_]+$/u.test(column)) throw new Error('INVALID_STRUCTURAL_FILTER_COLUMN');
          if (expression.startsWith('eq.')) conditions.push(column + '=' + literal(expression.slice(3)));
          else if (expression.startsWith('gt.')) conditions.push(column + '>' + literal(expression.slice(3)));
          else if (expression.startsWith('in.(') && expression.endsWith(')')) {
            const values = expression.slice(4, -1).split(',').map(value => value.startsWith('"') ? z.string().parse(JSON.parse(value)) : value);
            conditions.push(column + ' in (' + values.map(literal).join(',') + ')');
          } else throw new Error('INVALID_STRUCTURAL_FILTER');
        }
        const limit = Number(url.searchParams.get('limit') ?? 1001), offset = Number(url.searchParams.get('offset') ?? 0);
        if (!Number.isInteger(limit) || limit < 1 || limit > 1001 || !Number.isInteger(offset) || offset < 0 || offset > 10000) throw new Error('INVALID_STRUCTURAL_BOUNDS');
        const order = (url.searchParams.get('order') ?? '').split(',').filter(Boolean).map(part => {
          const match = /^([a-z_]+)\.(asc|desc)$/u.exec(part);
          if (!match) throw new Error('INVALID_STRUCTURAL_ORDER');
          return match[1] + ' ' + match[2];
        });
        const sql = `select coalesce(jsonb_agg(r),'[]'::jsonb) from (select ${selected} from public.${name}`
          + (conditions.length ? ' where ' + conditions.join(' and ') : '') + (order.length ? ' order by ' + order.join(',') : '')
          + ` limit ${limit} offset ${offset}) r`;
        value = config.asynchronousReadQueries ? JSON.parse(await executeAsyncRead(sql)) as unknown : read(sql);
      }
      if (init?.signal?.aborted) throw init.signal.reason;
      const headers = new Headers(init?.headers);
      if (headers.get('accept')?.includes('vnd.pgrst.object')) {
        if (!Array.isArray(value) || value.length !== 1) return Response.json({ code: 'PGRST116', message: 'Expected one local row' }, { status: 406 });
        value = value[0];
      }
      return Response.json(value);
    } catch (error) {
      return Response.json(error instanceof PgFailure ? error.detail : { code: 'LOCAL_SQL_FAILURE', message: error instanceof Error ? error.message : 'STRUCTURAL_TRANSPORT_FAILED' }, { status: 400 });
    }
  };
  const db = createClient(ORIGIN, 'synthetic-development-placeholder', { global: { fetch: fetcher },
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } });
  const serverLogs = () => {
    const result = spawnSync('/usr/bin/docker', [...docker, 'logs', '--timestamps', CONTAINER],
      { encoding: 'utf8', maxBuffer: 64000000 });
    if (result.error || result.status !== 0) throw new Error('LOCAL_POSTGRES_LOG_READ_FAILED', { cause: result.error });
    return result.stdout + result.stderr;
  };
  const drainReads = async () => { while (pendingReads.size) await Promise.allSettled([...pendingReads]); };
  const closeReadSession = async () => {
    readSessionClosing = true;
    await drainReads();
    const child = readSession;
    if (!child) return;
    await new Promise<void>(done => { child.once('close', () => done()); child.stdin.end('\\q\n'); });
  };
  return { db, read, write, execute, trace, inspection, config, database, serverLogs, drainReads, closeReadSession };
}
type Transport = Awaited<ReturnType<typeof createTask1ReadinessPgTransport>>;

/** No schema runs unless this separate call is explicitly enabled and the reviewed hash still matches. */
export function bootstrapTask1ReadinessPg(local: Transport) {
  if (!local.config.applyReviewedSchema) throw new Error('REVIEWED_FRESH_SCHEMA_APPLICATION_NOT_AUTHORIZED');
  const migration = readFileSync(resolve('supabase/migrations/20261017010000_general_person_identity_evidence.sql'), 'utf8');
  if (sha256(migration) !== local.config.approvedMigrationSha256) throw new Error('REVIEWED_STRUCTURAL_MIGRATION_HASH_CHANGED');
  bootstrapTask1ReadinessPrerequisites(local);
  local.write(migration);
}

/** Fresh synthetic HEAD control uses existing prerequisites without applying person SQL. */
function bootstrapTask1ReadinessPrerequisites(local: Transport) {
  if (local.read("select to_jsonb(to_regclass('public.entities') is null)", 'postgres') !== true) throw new Error('EMPTY_FRESH_STRUCTURAL_DATABASE_REQUIRED');
  const initial = readFileSync(resolve('supabase/migrations/20260306150813_initial_schema.sql'), 'utf8');
  local.write(`do $$ begin
    if not exists(select 1 from pg_roles where rolname='anon') then create role anon; end if;
    if not exists(select 1 from pg_roles where rolname='authenticated') then create role authenticated; end if;
    if not exists(select 1 from pg_roles where rolname='service_role') then create role service_role bypassrls; end if;
  end $$;` + initial.slice(initial.indexOf('CREATE TYPE entity_type'), initial.indexOf('CREATE TYPE content_source'))
    + initial.slice(initial.indexOf('CREATE TABLE entities ('), initial.indexOf('CREATE INDEX idx_entities_type')) + `
    create table articles(id uuid primary key,title text,content text,url text,published_at timestamptz,platform text);
    create table knowledge_chunks(id uuid primary key,content text,source_url text,published_at timestamptz,page_start integer,page_end integer);
    create table pmg_content(id uuid primary key,title text,body text,source_url text,published_at timestamptz);
    grant select,insert,update on entities to service_role;
    grant select on articles,knowledge_chunks,pmg_content to service_role;`);
  for (const name of PREREQUISITES) local.write(readFileSync(resolve('supabase/migrations', name), 'utf8'));
}

function snapshot(local: Transport): unknown {
  const tables = [['entities', 'id'], ['entity_register_heads', 'register_id'], ['entity_register_versions', 'id'],
    ['entity_register_names', 'version_id,identity_key'], ['entity_authority_bindings', 'identity_key'],
    ['entity_publication_receipts', 'id'], ['entity_publication_binding_versions', 'publication_hash,identity_key'],
    ['entity_person_name_surfaces', 'publication_hash,identity_key,normalized_name'],
    ['entity_discovery_observations', 'id'], ['entity_evidence_connections', 'id'], ['articles', 'id']];
  return local.read('select jsonb_build_object(' + tables.map(([name, order]) => literal(name)
    + `,(select coalesce(jsonb_agg(to_jsonb(r) order by ${order}),'[]'::jsonb) from public.${name} r)`).join(',') + ')', 'postgres');
}
function syntheticPerson(expected: PersonCanonical, collectedAt: number, reviewedAt: number, now: number) {
  const person = structuredClone(personIdentityFixture(now).archive.people[0]);
  const alias = expected.name + ' River';
  person.entity.canonical_id = expected.id; person.entity.canonical_name = expected.name;
  person.entity.candidate_id = sha256('structural-person:' + expected.id);
  for (const [index, source] of person.sources.entries()) {
    const text = `${expected.name} works with RiverWatch on community water monitoring and is also identified as ${alias}. Source ${index + 1}.`;
    source.text = text; source.raw = `<html><body><p>${text}</p></body></html>`;
    source.source.collected_at = new Date(collectedAt).toISOString();
    source.source.raw_sha256 = sha256(source.raw); source.source.text_sha256 = sha256(text);
    source.source.requested_url += '-' + expected.id; source.source.final_url = source.source.requested_url;
    person.entity.checks[index].passages = [{ quote: text }];
  }
  const sourceIds = person.sources.map(source => source.source.source_id);
  person.entity.claims = [{ kind: 'identity', value: expected.name, valid_from: null, valid_to: null, source_ids: sourceIds }];
  person.review.canonicalId = expected.id; person.review.expected = expected;
  person.review.anchors = [{ value: 'RiverWatch', sourceIds }];
  person.review.aliases = [{ value: alias, sourceIds: sourceIds.slice(0, 2) }];
  person.review.reviewedAt = new Date(reviewedAt).toISOString();
  person.review.candidateSha256 = assessRetainedPersonEvidence(person.entity, person.sources, now).candidateSha256;
  const archive = { version: 'person-identity-archive-v1' as const, people: [person] };
  preparePersonIdentityArchive(archive, [expected], now);
  return { request: preparePersonPublication(buildPersonCollection(archive, now), now), alias };
}
function article(control: Control, index: number): ObservationSource {
  const text = `${control.name} leads RiverWatch in community water monitoring.`;
  return { sourceIdentity: 'articles', sourceRecordId: `c9300000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    text, sourceSha256: sha256(text), sourceUrl: 'https://fixture.invalid/task1-structural-' + index,
    sourceClass: 'news', publishedAt: '2020-01-01T00:00:00Z', pageStart: null, pageEnd: null };
}
function insertArticles(local: Transport, sources: ObservationSource[]) {
  for (const source of sources) local.write(`insert into public.articles(id,title,content,url,published_at,platform) values(`
    + `${literal(source.sourceRecordId)}::uuid,NULL,${literal(source.text)},${literal(source.sourceUrl!)} ,${literal(source.publishedAt!)}::timestamptz,'rss')`);
}

export async function runTask1ReadinessPg(config: Task1ReadinessPgConfig) {
  if (!/^[a-z0-9-]+[.]json$/u.test(config.outputName)) throw new Error('INVALID_STRUCTURAL_EVIDENCE_NAME');
  const target = join(EVIDENCE_DIRECTORY, config.outputName);
  if (existsSync(target)) throw new Error('STRUCTURAL_EVIDENCE_ALREADY_EXISTS');
  const local = await createTask1ReadinessPgTransport({ ...config, asynchronousReadQueries: true });
  const checks: Check[] = [], captures: Array<{ state: string; outputs: Capture[] }> = [];
  const faults: Array<{ state: string; error: SqlFailure }> = [];
  const measurements: Array<{ reader: string; query: string; returnedRows: number; milliseconds: number;
    readinessCalls: Record<string, number>; readinessLogLines: number; failureLogLines: number }> = [];
  let status: 'PARTIAL' | 'PASSED' = 'PARTIAL';
  let failure: string | null = null;
  const persist = () => {
    mkdirSync(EVIDENCE_DIRECTORY, { recursive: true });
    writeFileSync(target, JSON.stringify({ status, failure, scope: 'Fresh synthetic structural mechanics only; no frozen-cohort equivalence or real-person acceptance',
      environment: { container: CONTAINER, database: local.database, network: 'none' }, migrationSha256: config.approvedMigrationSha256,
      sourceSchema: 'Minimal independent source projections; entity tables and functions use the repository migrations',
      checks, captures, faults, measurements, sqlTrace: local.trace }, null, 2) + '\n');
  };
  const check = (name: string, expected: unknown, actual: unknown, query?: string) => {
    const matches = stableJson(expected) === stableJson(actual);
    checks.push({ name, query: query ?? local.trace.at(-1)?.sql ?? 'application reader output',
      expected, actual, result: matches ? 'PASS' : 'FAIL' }); persist();
    if (!matches) throw new Error('STRUCTURAL_CHECK_FAILED:' + name);
  };
  async function captureNonperson(state: string, controls: Control[]): Promise<Capture[]> {
    const outputs: Capture[] = [];
    const capture = async (label: string, operation: () => Promise<unknown>) => {
      const value = await operation(), serialization = JSON.stringify(value);
      if (serialization === undefined) throw new Error('NON_JSON_STRUCTURAL_READER_OUTPUT');
      outputs.push({ label, value, serialization, sha256: sha256(serialization) }); return value;
    };
    for (const control of controls) {
      const repository = createEntityEvidenceRepository(local.db);
      const names = await capture(control.identityKey + ':query', () => repository.findQueryIdentities(control.name));
      if (!Array.isArray(names) || !names.includes(control.identityKey)) throw new Error('EMPTY_POSITIVE_NONPERSON_QUERY:' + control.name);
      await capture(control.identityKey + ':directory', () => repository.searchDirectoryProfiles(control.name, Date.now()));
      for (const alias of control.aliases) await capture(control.identityKey + ':alias:' + alias,
        () => repository.findQueryIdentities(alias));
      const verified = await capture(control.identityKey + ':verified', () => loadVerifiedEntityEvidence(repository, control.identityKey, Date.now(), 50));
      if (!record(verified) || !Array.isArray(verified.passages) || verified.passages.length === 0) throw new Error('EMPTY_POSITIVE_NONPERSON_VERIFIED:' + control.name);
      const direct = await capture(control.identityKey + ':direct', () => createConnectionRepository(local.db,
        createEntityEvidenceRepository(local.db)).lookupEntityEvidence(control.canonicalId, 50));
      const snapshotRepository = createEntityEvidenceRepository(local.db);
      await snapshotRepository.prefetchQuery('', undefined, [control.canonicalId]);
      const warm = await capture(control.identityKey + ':snapshot', () => snapshotRepository.connectionReader().lookupEntityEvidence(control.canonicalId, 50));
      const request = await capture(control.identityKey + ':request', () => createRequestConnectionRepository(local.db,
        [control.canonicalId]).lookupEntityEvidence(control.canonicalId, 50));
      for (const value of [direct, warm, request]) if (!record(value) || !Array.isArray(value.citations) || value.citations.length === 0) {
        throw new Error('EMPTY_POSITIVE_NONPERSON_CONNECTION:' + control.name);
      }
    }
    captures.push({ state, outputs }); persist(); return outputs;
  }
  const compareCaptures = (name: string, expected: Capture[], actual: Capture[]) => check(name,
    expected.map(value => ({ label: value.label, serialization: value.serialization })),
    actual.map(value => ({ label: value.label, serialization: value.serialization })));
  try {
    if (config.applyReviewedSchema) bootstrapTask1ReadinessPg(local);
    check('fresh empty canonical fixture', 0, local.read('select to_jsonb(count(*)) from public.entities', 'postgres'));
    const base = resolve('__tests__/fixtures/non-parliament-v2');
    const census = z.array(z.object({ id: z.uuid(), name: z.string(), type: z.string(), metadata: row.nullable() })).parse(JSON.parse(readFileSync(join(base, 'canonical-entities.json'), 'utf8')));
    local.write(`insert into public.entities(id,name,slug,type,metadata) select id,name,'structural-'||id::text,type::public.entity_type,metadata from jsonb_to_recordset(${json(census)}) r(id uuid,name text,type text,metadata jsonb)`);
    const manifest = captureManifestSchema.parse(JSON.parse(readFileSync(join(base, 'captures.json'), 'utf8'))), files: Record<string, string> = {};
    for (const source of manifest.sources) for (const name of [source.receipt_file, source.html_file]) if (name) files[name] = readFileSync(join(base, name), 'utf8');
    const now = Date.now();
    const institution = buildInstitutionRegisterCollection(prepareInstitutionSourceArchive(census as CanonicalEntity[], manifest, files, implementationHash(), now), now);
    await publishInstitutions(local.db, institution, now);
    const partyBase = resolve('__tests__/fixtures/entity-appointment-proof/parliament-parties');
    const party: OrganizationCapture = { kind: 'parliament_parties', ...JSON.parse(readFileSync(partyBase + '.meta.json', 'utf8')) as Omit<OrganizationCapture, 'kind' | 'raw'>,
      raw: readFileSync(partyBase + '.html', 'utf8') };
    const raw = 'Official Name: Example Mining Ltd\nRegistration No: 2024/123456/07\nEnterprise Type: Private Company';
    const company: OrganizationCapture = { kind: 'cipc_record', raw, sourceSha256: sha256(raw),
      sourceUrl: 'https://www.cipc.co.za/fixture-record', retrievedAt: new Date(now - 60000).toISOString() };
    const current = rows.parse(local.read("select coalesce(jsonb_agg(jsonb_build_object('id',id,'name',name,'type',type::text,'metadata',metadata) order by id),'[]'::jsonb) from public.entities"));
    const organization = buildOrganizationCollection(prepareOrganizationArchive([party, company], current.map(value => z.object({ id: z.uuid(), name: z.string(), type: z.string(), metadata: row.nullable() }).parse(value)), now), now);
    await publishOrganizations(local.db, organization, now);
    const available = [...institutionCollectionIdentities(institution, now), ...organizationCollectionIdentities(organization, now)];
    const controls = ['Economic Freedom Fighters', 'Example Mining Ltd', 'National Prosecuting Authority'].map(name => {
      const identity = available.find(value => value.name === name);
      if (!identity) throw new Error('NONPERSON_SYNTHETIC_CONTROL_MISSING:' + name);
      return { canonicalId: identity.canonicalId, identityKey: identity.identityKey, name, aliases: [...identity.aliases] };
    });
    const sourceControls = controls.map((control, index) => article(control, index + 1)); insertArticles(local, sourceControls);
    const connectionResult = await (await createPublishedCorpusConnector(local.db, Date.now() + 30000)).connect(sourceControls);
    check('real-writer nonperson connections', 3, connectionResult.inserted);
    const baseline = await captureNonperson('nonperson-only', controls);
    const expectedY: PersonCanonical = { id: Y_ID, name: 'Fresh Readiness Civic', type: 'person', metadata: {} };
    const expectedZ: PersonCanonical = { id: Z_ID, name: 'Expiring Readiness Civic', type: 'person', metadata: {} };
    const expectedX: PersonCanonical = { id: X_ID, name: 'Corrupted Readiness Civic', type: 'person', metadata: {} };
    local.write(`insert into public.entities(id,name,slug,type,metadata) select id,name,'structural-'||id::text,type::public.entity_type,metadata from jsonb_to_recordset(${json([expectedY, expectedZ, expectedX])}) r(id uuid,name text,type text,metadata jsonb)`);
    const publishedAt = Date.now(), expiry = publishedAt + 60000;
    const zPublication = syntheticPerson(expectedZ, expiry - 7 * DAY, publishedAt - 1000, publishedAt);
    const receiptZ = await submitPersonPublication(local.db, zPublication.request);
    const zControl: Control = { canonicalId: Z_ID, identityKey: personIdentityKey(Z_ID), name: expectedZ.name, aliases: [zPublication.alias] };
    const zArticle = article(zControl, 4); insertArticles(local, [zArticle]);
    check('real-writer Z connection before proof expiry', 1, (await (await createPublishedCorpusConnector(local.db, Date.now() + 30000)).connect([zArticle])).inserted);
    const yPublication = syntheticPerson(expectedY, Date.now() - 60000, Date.now() - 1000, Date.now());
    const receiptY = await submitPersonPublication(local.db, yPublication.request);
    const yControl: Control = { canonicalId: Y_ID, identityKey: personIdentityKey(Y_ID), name: expectedY.name, aliases: [yPublication.alias] };
    const yArticle = article(yControl, 5); insertArticles(local, [yArticle]);
    check('real-writer Y connection', 1, (await (await createPublishedCorpusConnector(local.db, Date.now() + 30000)).connect([yArticle])).inserted);
    const extraYArticles = [article(yControl, 7), article(yControl, 8)]; insertArticles(local, extraYArticles);
    check('real-writer additional Y rows for measured N', 2,
      (await (await createPublishedCorpusConnector(local.db, Date.now() + 30000)).connect(extraYArticles)).inserted);
    const xPublication = syntheticPerson(expectedX, Date.now() - 60000, Date.now() - 1000, Date.now());
    const receiptX = await submitPersonPublication(local.db, xPublication.request);
    const xControl: Control = { canonicalId: X_ID, identityKey: personIdentityKey(X_ID), name: expectedX.name, aliases: [xPublication.alias] };
    const xArticle = article(xControl, 6); insertArticles(local, [xArticle]);
    check('real-writer X connection before deliberate corruption', 1, (await (await createPublishedCorpusConnector(local.db, Date.now() + 30000)).connect([xArticle])).inserted);
    check('numbered real-writer Y and Z receipts', true, BigInt(receiptY.publicationRevision) > BigInt(receiptZ.publicationRevision));
    if (Date.now() >= expiry) throw new Error('Z_EXPIRED_BEFORE_PREEXPIRY_ACCEPTANCE_CHECK');
    const beforeAge = snapshot(local);
    while (Date.now() <= expiry + 250) await delay(Math.min(1000, expiry + 300 - Date.now()));
    check('natural proof ageing changes no persisted record', beforeAge, snapshot(local));
    check('Z receipt precedes its actual proof expiry', true, local.read(`select to_jsonb(r.created_at<v.observed_at+interval '7 days') from public.entity_publication_receipts r join public.entity_register_versions v on v.id=r.manifest->>'versionId' where r.id=${literal(receiptZ.publicationHash)}`));
    compareCaptures('nonperson outputs survive fresh Y and naturally stale Z', baseline, await captureNonperson('mixed-y-z', controls));
    const page = await local.db.rpc('list_readable_person_identities', { p_after: null, p_limit: 100, p_revision: null });
    if (page.error) throw new Error('MIXED_PERSON_PAGE_FAILED', { cause: page.error });
    const accepted = z.object({ rows: z.array(z.object({ record_id: z.string() })) }).parse(page.data);
    check('fresh X/Y and naturally stale Z remain accepted', [X_ID, Y_ID, Z_ID].sort(), accepted.rows.map(value => value.record_id).sort());
    const mixedSnapshot = snapshot(local), nullReceiptId = sha256('structural-legacy-L');
    const legacyInsert = `insert into public.entities(id,name,slug,type,metadata) values(${literal(L_ID)}::uuid,'Legacy Readiness Civic','structural-legacy-l','person','{}'::jsonb);`
      + `insert into public.entity_publication_receipts(id,request_sha256,manifest,entities_inserted,bindings_inserted,bindings_reused,connections_inserted) values(${literal(nullReceiptId)},${literal(sha256('structural-legacy-request-L'))},${json({ registerId: 'za-verified-people', identities: [personIdentityKey(L_ID)] })},0,0,0,0)`;
    local.write(legacyInsert);
    const afterX = snapshot(local);
    compareCaptures('unreviewed L does not interrupt nonperson readers', baseline, await captureNonperson('mixed-legacy-x-y-z', controls));
    check('unreviewed L has no accepted binding', 0, local.read(`select to_jsonb(count(*)) from public.readable_person_binding_versions() where identity_key=${literal(personIdentityKey(L_ID))}`));
    const mixedReadiness = z.object({ diagnostics: z.array(z.object({ identityKey: z.string(), canonicalId: z.string().nullable(), reason: z.string() })) })
      .parse(local.read('select public.person_publication_readiness()'));
    check('legacy L is explicitly named for reconciliation', { identityKey: personIdentityKey(L_ID), canonicalId: L_ID,
      reason: 'PERSON_LEGACY_RECONCILIATION_REQUIRED' }, mixedReadiness.diagnostics.find(value => value.identityKey === personIdentityKey(L_ID)));
    check('stale Z is explicitly named for later review', { identityKey: zControl.identityKey, canonicalId: Z_ID,
      reason: 'PERSON_IDENTITY_PROOF_STALE' }, mixedReadiness.diagnostics.find(value => value.identityKey === zControl.identityKey));
    const countersSql = `select coalesce(jsonb_object_agg(p.proname,s.calls),'{}'::jsonb)
      from pg_stat_user_functions s join pg_proc p on p.oid=s.funcid
      where p.proname in ('person_publication_readiness','readable_person_binding_versions',
        'person_read_identity_states','person_read_head_state')`;
    const countLogLines = (logs: string, label: string) => logs.split('\n').filter(line => line.includes(label)).length;
    async function measureReader(reader: string, query: string, operation: () => Promise<number>) {
      local.write('select pg_stat_reset()');
      const beforeLogs = local.serverLogs(), started = performance.now();
      const returnedRows = await operation(), milliseconds = performance.now() - started;
      const readinessCalls = z.record(z.string(), z.number().int().nonnegative()).parse(local.read(countersSql, 'postgres'));
      const afterLogs = local.serverLogs();
      measurements.push({ reader, query, returnedRows, milliseconds, readinessCalls,
        readinessLogLines: countLogLines(afterLogs, 'PERSON_READINESS_DIAGNOSTIC:') - countLogLines(beforeLogs, 'PERSON_READINESS_DIAGNOSTIC:'),
        failureLogLines: countLogLines(afterLogs, 'PERSON_READ_FAILED:') - countLogLines(beforeLogs, 'PERSON_READ_FAILED:') });
      persist();
    }
    await measureReader('person names SQL result', `select public.find_person_entity_register_names_result(array[${literal(expectedY.name.toLowerCase())}],null)`, async () =>
      z.object({ rows: z.array(row) }).parse(local.read(`select public.find_person_entity_register_names_result(array[${literal(expectedY.name.toLowerCase())}],null)`)).rows.length);
    await measureReader('person directory SQL result', `select public.search_person_entity_directory_result(array['fresh','readiness','civic'])`, async () =>
      z.object({ rows: z.array(row) }).parse(local.read("select public.search_person_entity_directory_result(array['fresh','readiness','civic'])")).rows.length);
    await measureReader('person evidence SQL result', `select public.lookup_person_entity_evidence_result(array[${literal(yControl.identityKey)}],50,null)`, async () =>
      z.object({ rows: z.array(row) }).parse(local.read(`select public.lookup_person_entity_evidence_result(array[${literal(yControl.identityKey)}],50,null)`)).rows.length);
    await measureReader('application lookup result', `createEntityEvidenceRepository(db).findQueryIdentitiesResult(${expectedY.name})`, async () =>
      (await createEntityEvidenceRepository(local.db).findQueryIdentitiesResult(expectedY.name)).identityKeys.length);
    await measureReader('application directory result', `createEntityEvidenceRepository(db).searchDirectoryProfilesResult(${expectedY.name})`, async () =>
      (await createEntityEvidenceRepository(local.db).searchDirectoryProfilesResult(expectedY.name, Date.now())).profiles.length);
    await measureReader('application direct evidence', `createConnectionRepository(db).lookupEntityEvidence(${Y_ID},50)`, async () =>
      (await createConnectionRepository(local.db).lookupEntityEvidence(Y_ID, 50)).citations.length);
    await measureReader('application snapshot evidence', `prefetchQuery('',undefined,[${Y_ID}]); connectionReader().lookupEntityEvidence(${Y_ID},50)`, async () => {
      const repository = createEntityEvidenceRepository(local.db); await repository.prefetchQuery('', undefined, [Y_ID]);
      return (await repository.connectionReader().lookupEntityEvidence(Y_ID, 50)).citations.length;
    });
    await measureReader('application request evidence', `createRequestConnectionRepository(db,[${Y_ID}]).lookupEntityEvidence(${Y_ID},50)`, async () =>
      (await createRequestConnectionRepository(local.db, [Y_ID]).lookupEntityEvidence(Y_ID, 50)).citations.length);
    const nonpersonSql = (control: Control) => `select jsonb_build_object(
      'names',(select coalesce(jsonb_agg(r),'[]'::jsonb) from public.find_nonperson_entity_register_names(array[${literal(control.name.toLowerCase())}],null) r),
      'directory',(select coalesce(jsonb_agg(r),'[]'::jsonb) from public.search_nonperson_entity_directory(${encode(control.name.toLowerCase().split(' '))}) r),
      'evidence',(select coalesce(jsonb_agg(r),'[]'::jsonb) from public.lookup_nonperson_entity_evidence(array[${literal(control.identityKey)}],50,null) r))`;
    const nonpersonSqlBaseline = controls.map(control => local.read(nonpersonSql(control)));
    const aclSql = `select jsonb_build_object('surfaces',(select to_jsonb(relacl) from pg_class where oid='public.entity_person_name_surfaces'::regclass),
      'helper',(select to_jsonb(proacl) from pg_proc where oid='public.has_person_read_candidates(text[],text[],text,text[])'::regprocedure))`;
    const originalAcl = local.read(aclSql, 'postgres');
    for (const [faultName, revokeSql, restoreSql, privilegeSql] of [
      ['surfaces SELECT privilege', 'revoke select on public.entity_person_name_surfaces from service_role',
        'grant select on public.entity_person_name_surfaces to service_role',
        "select to_jsonb(has_table_privilege('service_role','public.entity_person_name_surfaces','SELECT'))"],
      ['candidate helper EXECUTE privilege', 'revoke execute on function public.has_person_read_candidates(text[],text[],text,text[]) from service_role',
        'grant execute on function public.has_person_read_candidates(text[],text[],text,text[]) to service_role',
        "select to_jsonb(has_function_privilege('service_role','public.has_person_read_candidates(text[],text[],text,text[])','EXECUTE'))"],
    ]) {
      try {
        local.write(revokeSql);
        check(faultName + ' is effectively revoked', false, local.read(privilegeSql, 'postgres'), revokeSql + '; ' + privilegeSql);
        check(faultName + ' cannot change independent nonperson SQL', nonpersonSqlBaseline,
          controls.map(control => local.read(nonpersonSql(control))), controls.map(nonpersonSql).join(';\n'));
        const repository = createEntityEvidenceRepository(local.db);
        const lookup = await repository.findQueryIdentitiesResult(expectedY.name);
        const directory = await repository.searchDirectoryProfilesResult(expectedY.name, Date.now());
        const evidence = await createConnectionRepository(local.db).lookupEntityEvidence(Y_ID, 50);
        const diagnosticSchema = z.object({ sqlstate: z.literal('42501'), message: z.string().min(1), reader: z.string() });
        check(faultName + ' application lookup rows are withheld', [], lookup.identityKeys);
        check(faultName + ' lookup diagnostic SQLSTATE reaches caller', '42501', diagnosticSchema.parse(lookup.personDiagnostic).sqlstate,
          'findQueryIdentitiesResult(' + expectedY.name + ')');
        check(faultName + ' application directory rows are withheld', [], directory.profiles);
        check(faultName + ' directory diagnostic SQLSTATE reaches caller', '42501', diagnosticSchema.parse(directory.personDiagnostic).sqlstate,
          'searchDirectoryProfilesResult(' + expectedY.name + ')');
        check(faultName + ' evidence citations are withheld', [], evidence.citations);
        const evidenceSection = z.object({ state: z.literal('unavailable'), diagnostic: diagnosticSchema }).parse(evidence.personSection);
        check(faultName + ' evidence explicitly exposes unavailable person section', '42501', evidenceSection.diagnostic.sqlstate,
          'lookupEntityEvidence(' + Y_ID + ',50)');
        for (const [reader, operation] of [
          ['lookup', () => createEntityEvidenceRepository(local.db).findQueryIdentities(expectedY.name)],
          ['directory', () => createEntityEvidenceRepository(local.db).searchDirectoryProfiles(expectedY.name, Date.now())],
        ] as const) {
          try {
            await operation();
            throw new Error('LEGACY_PERSON_FAILURE_RETURNED_BARE_RESULT:' + reader);
          } catch (error) {
            if (!(error instanceof PersonReadUnavailableError)) throw error;
            check(faultName + ' legacy ' + reader + ' uses typed application diagnostic', '42501', error.diagnostic.sqlstate);
            check(faultName + ' legacy ' + reader + ' carries a partial application result', true,
              typeof error.partialResult === 'object' && error.partialResult !== null);
          }
        }
        for (const sql of [
          `select * from public.find_entity_register_names(array[${literal(expectedY.name.toLowerCase())}],null)`,
          "select * from public.search_entity_directory(array['fresh','readiness','civic'])",
          `select * from public.lookup_entity_evidence(array[${literal(yControl.identityKey)}],50,null)`,
        ]) {
          try { local.execute(sql, true); throw new Error('LEGACY_SQL_FAILURE_RETURNED_BARE_RESULT'); }
          catch (error) {
            if (!(error instanceof PgFailure)) throw error;
            check(faultName + ' compatibility SQL wrapper propagates ' + sql, '42501', error.detail.code, sql);
          }
        }
        for (const control of controls) {
          const partialLookup = await createEntityEvidenceRepository(local.db).findQueryIdentitiesResult(control.name);
          check(faultName + ' preserves application nonperson lookup ' + control.canonicalId, [control.identityKey], partialLookup.identityKeys);
          const partialDirectory = await createEntityEvidenceRepository(local.db).searchDirectoryProfilesResult(control.name, Date.now());
          check(faultName + ' preserves application nonperson profile ' + control.canonicalId, [control.canonicalId],
            partialDirectory.profiles.map(profile => profile.existingEntityId));
          check(faultName + ' preserves application nonperson citations ' + control.canonicalId, 1,
            (await createConnectionRepository(local.db).lookupEntityEvidence(control.canonicalId, 50)).citations.length);
        }
      } finally {
        local.write(restoreSql);
        check(faultName + ' exact ACL restoration', originalAcl, local.read(aclSql, 'postgres'), aclSql);
        check(faultName + ' changes no persisted rows', afterX, snapshot(local));
      }
    }
    const legacyRepository = createEntityEvidenceRepository(local.db);
    const legacyLookup = await legacyRepository.findQueryIdentitiesResult('Legacy Readiness Civic');
    check('legacy L lookup remains unavailable', [], legacyLookup.identityKeys);
    check('legacy L lookup diagnostic reaches caller', true,
      z.object({ sqlstate: z.literal('P0001'), message: z.string(), reader: z.string() })
        .parse(legacyLookup.personDiagnostic).message.includes(personIdentityKey(L_ID)));
    check('legacy L evidence remains unavailable', 0, (await createConnectionRepository(local.db, legacyRepository).lookupEntityEvidence(L_ID, 50)).citations.length);
    check('legacy L corpus entry remains unavailable', false, (await createPublishedCorpusConnector(local.db, Date.now() + 30000)).inventory.some(value => value.canonicalId === L_ID));
    const originalReceipt = local.read(`select to_jsonb(r) from public.entity_publication_receipts r where id=${literal(nullReceiptId)}`, 'postgres');
    const originalBinding = local.read(`select to_jsonb(r) from public.entity_publication_binding_versions r where identity_key=${literal(xControl.identityKey)}`, 'postgres');
    async function corruption(name: string, change: string, restore: string, unsafeProbe: string, code: string,
      verifyDiagnostic: () => Promise<void>) {
      try {
        local.write('set local session_replication_role=replica;' + change);
        try { local.execute(unsafeProbe, true, 'postgres'); throw new Error('REAL_POSTGRES_FAULT_NOT_PRODUCED:' + name); }
        catch (error) {
          if (!(error instanceof PgFailure)) throw error;
          faults.push({ state: name, error: error.detail }); check(name + ' actual PostgreSQL SQLSTATE', code, error.detail.code);
        }
        await verifyDiagnostic();
        compareCaptures(name + ' leaves nonperson outputs unchanged', baseline, await captureNonperson(name, controls));
      } finally {
        local.write('set local session_replication_role=replica;' + restore);
        check(name + ' exact row restoration', afterX, snapshot(local));
      }
    }
    const bindingBody = row.parse(originalBinding).body;
    async function verifyPersonPopulation(state: string, expectedIds: string[]) {
      const page = record(local.read('select public.list_readable_person_identities(null,100,null)'));
      check(state + ' accepted IDs', [...expectedIds].sort(), z.object({ rows: z.array(z.object({ record_id: z.string() })) })
        .parse(local.read('select public.list_readable_person_identities(null,100,null)')).rows.map(value => value.record_id).sort());
      check(state + ' person page is an object', true, page);
      for (const control of [yControl, zControl, xControl]) {
        const repository = createEntityEvidenceRepository(local.db);
        const resolved = (await repository.findQueryIdentitiesResult(control.name)).identityKeys;
        check(state + ' lookup ' + control.canonicalId, expectedIds.includes(control.canonicalId) ? [control.identityKey] : [], resolved);
        for (const alias of control.aliases) check(state + ' alias ' + alias,
          expectedIds.includes(control.canonicalId) ? [control.identityKey] : [], (await repository.findQueryIdentitiesResult(alias)).identityKeys);
        const found = await createConnectionRepository(local.db, repository).lookupEntityEvidence(control.canonicalId, 50);
        const expectedEvidence = control.canonicalId === Y_ID ? 3 : 1;
        check(state + ' evidence count ' + control.canonicalId,
          expectedIds.includes(control.canonicalId) && control.canonicalId !== Z_ID ? expectedEvidence : 0, found.citations.length);
      }
      const connector = await createPublishedCorpusConnector(local.db, Date.now() + 30000);
      check(state + ' person corpus enumeration', [...expectedIds].sort(), connector.inventory
        .filter(value => [X_ID, Y_ID, Z_ID].includes(value.canonicalId)).map(value => value.canonicalId).sort());
    }
    await verifyPersonPopulation('mixed-valid-x-y-z', [X_ID, Y_ID, Z_ID]);
    await corruption('malformed-person-uuid', `update public.entity_publication_binding_versions set body=jsonb_set(body,'{entityId}',to_jsonb('not-a-uuid'::text)) where identity_key=${literal(xControl.identityKey)}`,
      `update public.entity_publication_binding_versions set body=${json(bindingBody)} where identity_key=${literal(xControl.identityKey)}`,
      `select (body->>'entityId')::uuid from public.entity_publication_binding_versions where identity_key=${literal(xControl.identityKey)}`, '22P02', async () => {
        const readiness = z.object({ diagnostics: z.array(z.object({ identityKey: z.string(), canonicalId: z.string().nullable(),
          reason: z.string(), sqlstate: z.string().nullable(), publicationHash: z.string().nullable() })) })
          .parse(local.read('select public.person_publication_readiness()'));
        const diagnostic = readiness.diagnostics.find(value => value.identityKey === xControl.identityKey);
        check('malformed X diagnostic carries real SQLSTATE and original canonical owner', {
          identityKey: xControl.identityKey, canonicalId: X_ID, reason: 'PERSON_IDENTITY_PUBLICATION_MISMATCH',
          sqlstate: '22P02', publicationHash: receiptX.publicationHash }, diagnostic);
        await verifyPersonPopulation('malformed-x-valid-y-stale-z', [Y_ID, Z_ID]);
      });
    const originalMetadata = local.read(`select metadata from public.entities where id=${literal(X_ID)}::uuid`, 'postgres');
    await corruption('malformed-person-owner-keys', `update public.entities set metadata=jsonb_set(metadata,'{authorityKeys}',jsonb_build_object(${literal(xControl.identityKey)},true)) where id=${literal(X_ID)}::uuid`,
      `update public.entities set metadata=${json(originalMetadata)} where id=${literal(X_ID)}::uuid`,
      `select jsonb_array_elements_text(metadata->'authorityKeys') from public.entities where id=${literal(X_ID)}::uuid`, '22023', async () => {
        const readiness = z.object({ diagnostics: z.array(z.object({ identityKey: z.string(), canonicalId: z.string().nullable(), reason: z.string() })) })
          .parse(local.read('select public.person_publication_readiness()'));
        check('malformed owner keys diagnostic names only X', { identityKey: xControl.identityKey, canonicalId: X_ID,
          reason: 'PERSON_IDENTITY_PUBLICATION_MISMATCH' }, readiness.diagnostics.find(value => value.identityKey === xControl.identityKey));
        await verifyPersonPopulation('malformed-owner-x-valid-y-stale-z', [Y_ID, Z_ID]);
      });
    const receiptManifest = row.parse(originalReceipt).manifest;
    async function verifyRegisterDiagnostic(receiptHash: string) {
      const readiness = z.object({ state: z.literal('unreconciled'), reason: z.literal('PERSON_RECEIPT_MANIFEST_INVALID'),
        registerDiagnostics: z.array(z.object({ receiptHash: z.string(), reason: z.string(), sqlstate: z.string() })) })
        .parse(local.read('select public.person_publication_readiness()'));
      check('malformed receipt diagnostic records actual SQLSTATE and receipt',
        { receiptHash, reason: 'PERSON_RECEIPT_MANIFEST_INVALID', sqlstate: '22023' },
        readiness.registerDiagnostics.find(value => value.receiptHash === receiptHash));
      const page = z.object({ diagnostics: z.array(z.object({ receiptHash: z.string(), reason: z.string(), sqlstate: z.string() })) })
        .parse(local.read('select public.person_publication_register_diagnostics(null,100)'));
      check('register diagnostic is inspectable through its own reader', true, page.diagnostics.some(value => value.receiptHash === receiptHash));
      const lookup = await createEntityEvidenceRepository(local.db).findQueryIdentitiesResult(expectedY.name);
      const directory = await createEntityEvidenceRepository(local.db).searchDirectoryProfilesResult(expectedY.name, Date.now());
      const evidence = await createConnectionRepository(local.db).lookupEntityEvidence(Y_ID, 50);
      for (const [reader, diagnostic] of [['lookup', lookup.personDiagnostic], ['directory', directory.personDiagnostic],
        ['evidence', evidence.personSection?.diagnostic]] as const) {
        const exposed = z.object({ sqlstate: z.literal('22023'), message: z.string(), reader: z.string() }).parse(diagnostic);
        check('malformed historical receipt reaches application ' + reader + ' diagnostic', true, exposed.message.includes(receiptHash));
      }
      await verifyPersonPopulation('malformed-register-' + receiptHash, []);
    }
    const numberedManifest = row.parse(local.read(`select to_jsonb(r) from public.entity_publication_receipts r where id=${literal(receiptZ.publicationHash)}`, 'postgres')).manifest;
    check('corrupted numbered receipt is not current head', true, local.read(`select to_jsonb(r.publication_revision<h.publication_revision) from public.entity_publication_receipts r cross join public.entity_register_heads h where r.id=${literal(receiptZ.publicationHash)} and h.register_id='za-verified-people'`));
    await corruption('malformed-numbered-nonhead-receipt', `update public.entity_publication_receipts set manifest=jsonb_set(manifest,'{identities}',to_jsonb('scalar'::text)) where id=${literal(receiptZ.publicationHash)}`,
      `update public.entity_publication_receipts set manifest=${json(numberedManifest)} where id=${literal(receiptZ.publicationHash)}`,
      `select jsonb_array_elements_text(manifest->'identities') from public.entity_publication_receipts where id=${literal(receiptZ.publicationHash)}`, '22023',
      () => verifyRegisterDiagnostic(receiptZ.publicationHash));
    await corruption('malformed-null-revision-receipt', `update public.entity_publication_receipts set manifest=jsonb_set(manifest,'{identities}',to_jsonb('scalar'::text)) where id=${literal(nullReceiptId)}`,
      `update public.entity_publication_receipts set manifest=${json(receiptManifest)} where id=${literal(nullReceiptId)}`,
      `select jsonb_array_elements_text(manifest->'identities') from public.entity_publication_receipts where id=${literal(nullReceiptId)}`, '22023',
      () => verifyRegisterDiagnostic(nullReceiptId));
    const originalHead = local.read("select to_jsonb(h) from public.entity_register_heads h where register_id='za-verified-people'", 'postgres');
    for (const [name, change, reason] of [
      ['missing-head', "delete from public.entity_register_heads where register_id='za-verified-people'", 'PERSON_PUBLICATION_HEAD_MISSING'],
      ['mismatched-head', "update public.entity_register_heads set publication_revision=publication_revision+1 where register_id='za-verified-people'", 'PERSON_PUBLICATION_HEAD_MISMATCH'],
    ]) {
      try {
        local.write('set local session_replication_role=replica;' + change);
        const readiness = z.object({ state: z.literal('unreconciled'), reason: z.string() }).parse(local.read('select public.person_publication_readiness()'));
        check(name + ' global diagnostic', reason, readiness.reason);
        await verifyPersonPopulation(name, []);
        compareCaptures(name + ' cannot interrupt nonperson readers', baseline, await captureNonperson(name, controls));
      } finally {
        local.write("set local session_replication_role=replica;delete from public.entity_register_heads where register_id='za-verified-people';"
          + `insert into public.entity_register_heads select * from jsonb_populate_record(null::public.entity_register_heads,${json(originalHead)})`);
        check(name + ' exact head restoration', afterX, snapshot(local));
      }
    }
    const functionSignature = 'public.person_read_head_state()';
    const functionState = () => local.read(`select jsonb_build_object('definition',pg_get_functiondef(p.oid),
      'acl',to_jsonb(p.proacl),'owner',p.proowner,'configuration',to_jsonb(p.proconfig)) from pg_proc p where p.oid=${literal(functionSignature)}::regprocedure`, 'postgres');
    const originalFunction = functionState(), definition = z.object({ definition: z.string() }).parse(originalFunction).definition;
    async function unexpectedFault(name: string, change: string, restore: string, query: string, code: string,
      language: 'sql' | 'plpgsql' = 'sql', expectedMessage?: string) {
      try {
        local.write('set local session_replication_role=replica;' + change);
        local.write(`create or replace function public.person_read_head_state() returns jsonb
          language ${language} stable security invoker set search_path=pg_catalog,public as ${literal(query)}`);
        for (const strictQuery of ['select public.person_read_head_state()',
          'select public.person_publication_readiness()', 'select public.list_readable_person_identities(null,100,null)',
          `select * from public.find_entity_register_names(array[${literal(expectedY.name.toLowerCase())}],null)`,
          "select * from public.search_entity_directory(array['fresh','readiness','civic'])",
          `select * from public.lookup_entity_evidence(array[${literal(yControl.identityKey)}],50,null)`]) {
          try { local.execute(strictQuery, true); throw new Error('UNEXPECTED_PERSON_ERROR_WAS_SWALLOWED:' + name); }
          catch (error) {
            if (!(error instanceof PgFailure)) throw error;
            faults.push({ state: name + ':strict', error: error.detail }); check(name + ' strict SQLSTATE ' + strictQuery, code, error.detail.code);
          }
        }
        try {
          await createEntityEvidenceRepository(local.db).getPersonReadiness();
          throw new Error('UNEXPECTED_APPLICATION_PERSON_ERROR_WAS_SWALLOWED:' + name);
        } catch (error) {
          if (!(error instanceof Error) || error.message !== 'PERSON_READINESS_UNAVAILABLE') throw error;
          const cause = z.object({ code: z.string(), message: z.string() }).passthrough().parse(error.cause);
          check(name + ' strict application preserves SQLSTATE', code, cause.code);
          if (expectedMessage) check(name + ' strict application preserves message', true, cause.message.includes(expectedMessage));
        }
        const safe = z.object({ state: z.literal('unavailable'), reason: z.literal('PERSON_READ_FAILED'),
          operatorDiagnostic: z.object({ sqlstate: z.string(), message: z.string() }) }).parse(local.read('select public.person_publication_readiness_status()'));
        check(name + ' safe status preserves the real SQLSTATE', code, safe.operatorDiagnostic.sqlstate);
        if (expectedMessage) check(name + ' safe status preserves near-matching message', expectedMessage, safe.operatorDiagnostic.message);
        const lookup = await createEntityEvidenceRepository(local.db).findQueryIdentitiesResult(expectedY.name);
        const directory = await createEntityEvidenceRepository(local.db).searchDirectoryProfilesResult(expectedY.name, Date.now());
        const evidence = await createConnectionRepository(local.db).lookupEntityEvidence(Y_ID, 50);
        for (const [reader, diagnostic] of [['lookup', lookup.personDiagnostic], ['directory', directory.personDiagnostic],
          ['evidence', evidence.personSection?.diagnostic]] as const) {
          const actual = z.object({ sqlstate: z.string(), message: z.string(), reader: z.string() }).parse(diagnostic);
          check(name + ' application ' + reader + ' preserves unexpected SQLSTATE', code, actual.sqlstate);
          if (expectedMessage) check(name + ' application ' + reader + ' masks unrecognized failure text', 'PERSON_READ_FAILED', actual.message);
        }
        compareCaptures(name + ' cannot interrupt nonperson readers', baseline, await captureNonperson(name, controls));
        const connector = await createPublishedCorpusConnector(local.db, Date.now() + 30000);
        check(name + ' corpus retains restricted failure', 'unavailable', connector.personReadiness.state);
        check(name + ' corpus retains all positive nonperson controls', controls.map(value => value.canonicalId).sort(),
          connector.inventory.filter(value => controls.some(control => control.canonicalId === value.canonicalId)).map(value => value.canonicalId).sort());
        check(name + ' corpus excludes unverified person population', 0, connector.inventory.filter(value => [X_ID, Y_ID, Z_ID].includes(value.canonicalId)).length);
      } finally {
        local.write(definition);
        local.write('set local session_replication_role=replica;' + restore);
        check(name + ' exact function owner ACL and definition restoration', originalFunction, functionState());
        check(name + ' exact row restoration', afterX, snapshot(local));
      }
    }
    await unexpectedFault('unexpected-real-22P02',
      `update public.entity_publication_binding_versions set body=jsonb_set(body,'{entityId}',to_jsonb('not-a-uuid'::text)) where identity_key=${literal(xControl.identityKey)}`,
      `update public.entity_publication_binding_versions set body=${json(bindingBody)} where identity_key=${literal(xControl.identityKey)}`,
      `select to_jsonb((body->>'entityId')::uuid) from public.entity_publication_binding_versions where identity_key=${literal(xControl.identityKey)}`, '22P02');
    await unexpectedFault('unexpected-real-22023',
      `update public.entity_publication_receipts set manifest=jsonb_set(manifest,'{identities}',to_jsonb('scalar'::text)) where id=${literal(nullReceiptId)}`,
      `update public.entity_publication_receipts set manifest=${json(receiptManifest)} where id=${literal(nullReceiptId)}`,
      `select to_jsonb(count(*)) from public.entity_publication_receipts r cross join lateral jsonb_array_elements_text(r.manifest->'identities') k(value) where r.id=${literal(nullReceiptId)}`, '22023');
    await unexpectedFault('near-matching-real-P0001', 'select 1', 'select 1',
      "begin raise exception using errcode='P0001',message='PERSON_PUBLICATION_HEAD_MISSING_extra'; end", 'P0001', 'plpgsql', 'PERSON_PUBLICATION_HEAD_MISSING_extra');
    const diagnosticIds: string[] = [];
    for (let index = 1; diagnosticIds.length < 105 && index <= 10000; index++) {
      const id = `e9400000-0000-4000-8000-${String(index).padStart(12, '0')}`;
      if (personIdentityKey(id) < xControl.identityKey) diagnosticIds.push(id);
    }
    if (diagnosticIds.length !== 105) throw new Error('DIAGNOSTIC_ORDER_FIXTURE_NOT_PREPARED');
    const diagnosticKeys = diagnosticIds.map(personIdentityKey);
    const diagnosticReceipts = [0, 1, 2].map(index => ({ id: sha256('structural-105-legacy-identities-' + index),
      keys: diagnosticKeys.slice(index * 50, (index + 1) * 50) }));
    try {
      local.write(`insert into public.entities(id,name,slug,type,metadata) select value::uuid,
        'Unreviewed Diagnostic Civic '||ordinality,'structural-diagnostic-'||ordinality,'person','{}'::jsonb
        from jsonb_array_elements_text(${json(diagnosticIds)}) with ordinality;
        insert into public.entity_publication_receipts(id,request_sha256,manifest,entities_inserted,bindings_inserted,bindings_reused,connections_inserted)
        select id,id,jsonb_build_object('registerId','za-verified-people','identities',keys),0,0,0,0
        from jsonb_to_recordset(${json(diagnosticReceipts)}) r(id text,keys jsonb)`);
      const seen: string[] = [];
      let cursor: string | null = null;
      let expectedCount: number | null = null;
      do {
        const value = z.object({ diagnostics: z.array(z.object({ identityKey: z.string() })), diagnosticCount: z.number(),
          nextDiagnosticCursor: z.string().nullable(), hasMoreDiagnostics: z.boolean() }).parse(local.read(`select public.person_publication_readiness(${encode(cursor)},100)`));
        if (expectedCount === null) expectedCount = value.diagnosticCount;
        check('identity diagnostic total remains stable', expectedCount, value.diagnosticCount);
        check('identity diagnostic cursor agrees with continuation', value.nextDiagnosticCursor !== null, value.hasMoreDiagnostics);
        if (value.hasMoreDiagnostics) check('non-final identity diagnostic page has 100 rows', 100, value.diagnostics.length);
        for (const entry of value.diagnostics) {
          if (seen.includes(entry.identityKey) || cursor !== null && entry.identityKey <= cursor) throw new Error('DIAGNOSTIC_KEY_DUPLICATED_OR_CURSOR_REWOUND');
          seen.push(entry.identityKey);
        }
        if (value.nextDiagnosticCursor !== null) check('identity diagnostic cursor is delivered last key', value.diagnostics.at(-1)?.identityKey, value.nextDiagnosticCursor);
        cursor = value.nextDiagnosticCursor;
      } while (cursor !== null);
      check('all identity diagnostics delivered without truncation', expectedCount, seen.length);
      check('all 105 unresolved controls remain diagnosable', true, diagnosticKeys.every(key => seen.includes(key)));
      check('identity diagnostics really cross the 100-row boundary', true, seen.length > 100);
      await verifyPersonPopulation('more-than-100-diagnostics', [X_ID, Y_ID, Z_ID]);
      compareCaptures('more than 100 diagnostics preserve positive nonperson results', baseline, await captureNonperson('more-than-100-diagnostics', controls));
      try {
        local.write(`set local session_replication_role=replica;update public.entity_publication_binding_versions
          set body=jsonb_set(body,'{entityId}',to_jsonb('not-a-uuid'::text)) where identity_key=${literal(xControl.identityKey)}`);
        const firstPage = z.object({ diagnostics: z.array(z.object({ identityKey: z.string() })), diagnosticCount: z.number() })
          .parse(local.read('select public.person_publication_readiness(null,100)'));
        check('invalid requested X lies beyond first readiness diagnostic page', false,
          firstPage.diagnostics.some(diagnostic => diagnostic.identityKey === xControl.identityKey));
        const lookup = await createEntityEvidenceRepository(local.db).findQueryIdentitiesResult(expectedX.name);
        const directory = await createEntityEvidenceRepository(local.db).searchDirectoryProfilesResult(expectedX.name, Date.now());
        const evidence = await createConnectionRepository(local.db).lookupEntityEvidence(X_ID, 50);
        for (const [reader, diagnostic] of [['lookup', lookup.personDiagnostic], ['directory', directory.personDiagnostic],
          ['evidence', evidence.personSection?.diagnostic]] as const) {
          const exposed = z.object({ sqlstate: z.literal('22P02'), message: z.string(), reader: z.string() }).parse(diagnostic);
          check('invalid X beyond page reaches application ' + reader + ' diagnostic', true,
            exposed.message.includes(xControl.identityKey));
        }
        check('invalid X beyond page lookup remains unavailable', [], lookup.identityKeys);
        check('invalid X beyond page directory remains unavailable', [], directory.profiles);
        check('invalid X beyond page evidence remains unavailable', [], evidence.citations);
      } finally {
        local.write(`set local session_replication_role=replica;update public.entity_publication_binding_versions
          set body=${json(bindingBody)} where identity_key=${literal(xControl.identityKey)}`);
      }
    } finally {
      local.write(`set local session_replication_role=replica;delete from public.entity_publication_receipts where id=any(${encode(diagnosticReceipts.map(value => value.id))});
        delete from public.entities where id=any(${encode(diagnosticIds)}::uuid[])`);
      check('identity pagination exact restoration', afterX, snapshot(local));
    }
    const registerReceipts = Array.from({ length: 105 }, (_, index) => sha256('structural-invalid-register-' + index));
    try {
      local.write(`set local session_replication_role=replica;
        insert into public.entity_publication_receipts(id,request_sha256,manifest,entities_inserted,bindings_inserted,bindings_reused,connections_inserted)
        select value,value,case when ordinality=1 then '{"registerId":"za-verified-people","identities":[null]}'::jsonb
          else '{"registerId":"za-verified-people","identities":"scalar"}'::jsonb end,0,0,0,0
        from jsonb_array_elements_text(${json(registerReceipts)}) with ordinality`);
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const value = z.object({ diagnostics: z.array(z.object({ receiptHash: z.string(), sqlstate: z.literal('22023') })),
          diagnosticCount: z.literal(105), nextCursor: z.string().nullable(), hasMore: z.boolean() })
          .parse(local.read(`select public.person_publication_register_diagnostics(${encode(cursor)},100)`));
        check('register diagnostic cursor agrees with continuation', value.nextCursor !== null, value.hasMore);
        if (value.hasMore) check('non-final register diagnostic page has 100 rows', 100, value.diagnostics.length);
        for (const entry of value.diagnostics) {
          if (seen.includes(entry.receiptHash) || cursor !== null && entry.receiptHash <= cursor) throw new Error('REGISTER_DIAGNOSTIC_DUPLICATED_OR_CURSOR_REWOUND');
          seen.push(entry.receiptHash);
        }
        if (value.nextCursor !== null) check('register diagnostic cursor is delivered last receipt', value.diagnostics.at(-1)?.receiptHash, value.nextCursor);
        cursor = value.nextCursor;
      } while (cursor !== null);
      check('all 105 register diagnostics delivered without truncation', [...registerReceipts].sort(), [...seen].sort());
      compareCaptures('register diagnostics preserve positive nonperson readers', baseline, await captureNonperson('more-than-100-register-diagnostics', controls));
    } finally {
      local.write(`set local session_replication_role=replica;delete from public.entity_publication_receipts where id=any(${encode(registerReceipts)})`);
      check('register pagination exact restoration', afterX, snapshot(local));
    }
    check('mixed controls retain their exact original persisted evidence', afterX, snapshot(local));
    check('baseline persistence changes are explicit synthetic additions', true, stableJson(mixedSnapshot) !== stableJson(afterX));
    status = 'PASSED'; persist();
    return { target, status, checks, captures, faults, measurements };
  } catch (error) {
    failure = error instanceof Error ? error.message : 'STRUCTURAL_SCENARIO_FAILED'; persist(); throw error;
  } finally {
    await local.closeReadSession();
  }
}

/** Targeted final-source control reuses only the exact-restored disposable mechanics database. */
export async function runTask1MissingBindingPg(config: Task1ReadinessPgConfig) {
  if (config.databaseName !== DATABASE || config.applyReviewedSchema) throw new Error('RESTORED_DISPOSABLE_DATABASE_REQUIRED');
  const migration = readFileSync(resolve('supabase/migrations/20261017010000_general_person_identity_evidence.sql'), 'utf8');
  if (sha256(migration) !== config.approvedMigrationSha256) throw new Error('REVIEWED_STRUCTURAL_MIGRATION_HASH_CHANGED');
  const target = join(EVIDENCE_DIRECTORY, config.outputName);
  if (existsSync(target)) throw new Error('MISSING_BINDING_EVIDENCE_ALREADY_EXISTS');
  const local = await createTask1ReadinessPgTransport(config);
  const checks: Check[] = [];
  const check = (name: string, expected: unknown, actual: unknown, query?: string) => {
    const matches = stableJson(expected) === stableJson(actual);
    checks.push({ name, query: query ?? local.trace.at(-1)?.sql ?? 'application reader output', expected, actual,
      result: matches ? 'PASS' : 'FAIL' });
    if (!matches) throw new Error('MISSING_BINDING_CHECK_FAILED:' + name);
  };
  let status: 'PARTIAL' | 'PASSED' = 'PARTIAL';
  let failure: string | null = null;
  const originalState = snapshot(local);
  const key = personIdentityKey(Y_ID);
  const originalBinding = row.parse(local.read(`select to_jsonb(b) from public.entity_authority_bindings b
    where identity_key=${literal(key)} and entity_id=${literal(Y_ID)}::uuid`, 'postgres'));
  const unboundPerson = 'f9500000-0000-4000-8000-000000000001';
  const unboundNonperson = 'f9500000-0000-4000-8000-000000000002';
  const controls = rows.parse(local.read(`select coalesce(jsonb_agg(r),'[]'::jsonb) from (select b.entity_id::text id,
    case when e.name='NPA' then 'National Prosecuting Authority' else e.name end name from public.entity_authority_bindings b
    join public.entities e on e.id=b.entity_id where b.register_id<>'za-verified-people' and b.entity_id in (
      select id from public.entities where name in ('Economic Freedom Fighters','Example Mining Ltd','NPA'))) r`));
  async function nonpersonCapture() {
    const outputs: Array<{ id: string; lookup: string[]; profiles: unknown; evidence: unknown }> = [];
    for (const stored of controls) {
      const control = z.object({ id: z.uuid(), name: z.string() }).parse(stored);
      const repository = createEntityEvidenceRepository(local.db);
      outputs.push({ id: control.id, lookup: (await repository.findQueryIdentitiesResult(control.name)).identityKeys,
        profiles: (await repository.searchDirectoryProfilesResult(control.name, Date.now())).profiles,
        evidence: await createConnectionRepository(local.db).lookupEntityEvidence(control.id, 50) });
    }
    return outputs;
  }
  try {
    check('targeted fixture has three positive nonperson controls', 3, controls.length);
    check('targeted Y still has its three real-writer citations', 3,
      (await createConnectionRepository(local.db).lookupEntityEvidence(Y_ID, 50)).citations.length);
    check('unbound controls do not conflict with existing rows', 0, local.read(`select to_jsonb(count(*)) from public.entities
      where id=any(${encode([unboundPerson, unboundNonperson])}::uuid[])`));
    local.write(`insert into public.entities(id,name,slug,type,metadata) values
      (${literal(unboundPerson)}::uuid,'Taskone Unbound Civic','taskone-unbound-civic','person','{}'::jsonb),
      (${literal(unboundNonperson)}::uuid,'Taskone Unbound Institution','taskone-unbound-institution','institution','{}'::jsonb)`);
    const before = JSON.stringify(await nonpersonCapture());
    local.write(`set local session_replication_role=replica;delete from public.entity_authority_bindings where identity_key=${literal(key)}`);
    check('accepted Y authority binding is actually deleted', 0,
      local.read(`select to_jsonb(count(*)) from public.entity_authority_bindings where identity_key=${literal(key)}`));
    check('deleted binding excludes Y from accepted person reads', 0,
      local.read(`select to_jsonb(count(*)) from public.readable_person_binding_versions() where identity_key=${literal(key)}`));
    const direct = await createConnectionRepository(local.db).lookupEntityEvidence(Y_ID, 50);
    const uppercaseDirect = await createConnectionRepository(local.db).lookupEntityEvidence(Y_ID.toUpperCase(), 50);
    const repository = createEntityEvidenceRepository(local.db);
    await repository.prefetchQuery('', undefined, [Y_ID]);
    const snapshotPage = await repository.connectionReader().lookupEntityEvidence(Y_ID, 50);
    const requestPage = await createRequestConnectionRepository(local.db, [Y_ID]).lookupEntityEvidence(Y_ID, 50);
    for (const [path, page] of [['direct', direct], ['uppercase direct', uppercaseDirect],
      ['snapshot', snapshotPage], ['request', requestPage]] as const) {
      check('deleted accepted binding ' + path + ' returns no citations', [], page.citations);
      const section = z.object({ personSection: z.object({ state: z.literal('unavailable'),
        diagnostic: z.object({ sqlstate: z.literal('P0001'), message: z.string(),
          reader: z.literal('lookup_person_entity_evidence_result') }) }) }).parse(page).personSection;
      check('deleted accepted binding ' + path + ' exposes its identity diagnostic', true,
        section.diagnostic.message.includes('PERSON_IDENTITY_PUBLICATION_MISMATCH') && section.diagnostic.message.includes(key));
    }
    for (const id of [unboundPerson, unboundNonperson]) check('unbound control retains exact empty evidence shape ' + id,
      { citations: [], nextCursor: null }, await createConnectionRepository(local.db).lookupEntityEvidence(id, 50));
    check('deleted person binding leaves all nonperson reader serializations unchanged', before, JSON.stringify(await nonpersonCapture()));
    status = 'PASSED';
  } catch (error) {
    failure = error instanceof Error ? error.message : 'MISSING_BINDING_SCENARIO_FAILED';
    throw error;
  } finally {
    local.write(`set local session_replication_role=replica;delete from public.entity_authority_bindings where identity_key=${literal(key)};
      insert into public.entity_authority_bindings select * from jsonb_populate_record(null::public.entity_authority_bindings,${json(originalBinding)});
      delete from public.entities where id=any(${encode([unboundPerson, unboundNonperson])}::uuid[])`);
    check('missing binding targeted control restores exact persisted state', originalState, snapshot(local));
    writeFileSync(target, JSON.stringify({ status, failure, scope: 'Exact-restored own disposable DB; final-source missing-binding regression only',
      migrationSha256: config.approvedMigrationSha256, environment: { container: CONTAINER, database: local.database, network: 'none' },
      checks, sqlTrace: local.trace }, null, 2) + '\n');
  }
  return { status, target, checks };
}

/** Runtime/HTTP facade inputs use real PostgreSQL faults and genuine timers, never mocked reads. */
export async function runTask1RuntimeResultPg(config: Task1ReadinessPgConfig) {
  if (config.databaseName !== DATABASE || config.applyReviewedSchema) throw new Error('RESTORED_DISPOSABLE_DATABASE_REQUIRED');
  const target = join(EVIDENCE_DIRECTORY, config.outputName);
  if (existsSync(target)) throw new Error('RUNTIME_RESULT_EVIDENCE_ALREADY_EXISTS');
  const local = await createTask1ReadinessPgTransport({ ...config, asynchronousReadQueries: true });
  const checks: Check[] = [];
  const check = (name: string, expected: unknown, actual: unknown, query?: string) => {
    const matches = stableJson(expected) === stableJson(actual);
    checks.push({ name, query: query ?? local.trace.at(-1)?.sql ?? 'application runtime result', expected, actual,
      result: matches ? 'PASS' : 'FAIL' });
    if (!matches) throw new Error('RUNTIME_RESULT_CHECK_FAILED:' + name);
  };
  const originalState = snapshot(local);
  const aclSql = "select to_jsonb(proacl) from pg_proc where oid='public.has_person_read_candidates(text[],text[],text,text[])'::regprocedure";
  const originalAcl = local.read(aclSql, 'postgres');
  const featureFlag = process.env.ENTITY_DISCOVERY_ENABLED;
  process.env.ENTITY_DISCOVERY_ENABLED = 'true';
  let status: 'PARTIAL' | 'PASSED' = 'PARTIAL';
  let failure: string | null = null;
  async function overlappedQuery(query: string) {
    const pending = startQueryEntityEvidence(local.db, query);
    // Primary retrieval finishes after one real second; the runtime's 250/1000/15000 ms bounds remain active.
    await delay(1000);
    return pending.collectResult();
  }
  const diagnosticSchema = z.object({ sqlstate: z.literal('42501'), message: z.string().min(1), reader: z.string().min(1) });
  try {
    const controls = ['Economic Freedom Fighters', 'Example Mining Ltd', 'National Prosecuting Authority'];
    const baseline: Array<{ name: string; profiles: string; bundles: string }> = [];
    for (const name of controls) {
      const directory = await searchRuntimeDirectoryProfilesResult(local.db, name);
      const query = await overlappedQuery(name);
      check('runtime baseline directory has positive nonperson profile ' + name, 1, directory.profiles.length);
      check('runtime baseline overlapped query has positive nonperson bundle ' + name, 1, query.bundles.length);
      baseline.push({ name, profiles: JSON.stringify(directory.profiles), bundles: JSON.stringify(query.bundles) });
    }
    local.write('revoke execute on function public.has_person_read_candidates(text[],text[],text,text[]) from service_role');
    check('runtime helper EXECUTE privilege really revoked', false,
      local.read("select to_jsonb(has_function_privilege('service_role','public.has_person_read_candidates(text[],text[],text,text[])','EXECUTE'))", 'postgres'));
    for (const before of baseline) {
      const directory = await searchRuntimeDirectoryProfilesResult(local.db, before.name);
      const query = await overlappedQuery(before.name);
      check('runtime directory delivers real SQLSTATE for ' + before.name, '42501', diagnosticSchema.parse(directory.personDiagnostic).sqlstate,
        'searchDirectoryProfilesResult(db,' + before.name + ')');
      check('runtime query delivers real SQLSTATE for ' + before.name, '42501', diagnosticSchema.parse(query.personDiagnostic).sqlstate,
        'startQueryEntityEvidence(db,' + before.name + '); scheduled turn; collectResult()');
      check('runtime directory preserves full nonperson profiles ' + before.name, before.profiles, JSON.stringify(directory.profiles));
      check('runtime query preserves full nonperson bundles ' + before.name, before.bundles, JSON.stringify(query.bundles));
    }
    const standalone = await loadQueryEntityEvidenceResult(local.db, 'Economic Freedom Fighters');
    check('standalone HTTP query facade preserves observed 42501 under its genuine collection budget', '42501',
      diagnosticSchema.parse(standalone.personDiagnostic).sqlstate, 'loadQueryEntityEvidenceResult(db,Economic Freedom Fighters)');
    const personDirectory = await searchRuntimeDirectoryProfilesResult(local.db, 'Fresh Readiness Civic');
    const personQuery = await loadQueryEntityEvidenceResult(local.db, 'Fresh Readiness Civic');
    check('runtime person directory is unavailable with no false profile', [], personDirectory.profiles);
    check('runtime person directory diagnostic reaches caller', '42501', diagnosticSchema.parse(personDirectory.personDiagnostic).sqlstate);
    check('runtime person query is unavailable with no false bundle', [], personQuery.bundles);
    check('runtime person query diagnostic reaches caller', '42501', diagnosticSchema.parse(personQuery.personDiagnostic).sqlstate);
    try {
      await searchRuntimeDirectoryProfiles(local.db, 'Economic Freedom Fighters');
      throw new Error('RUNTIME_LEGACY_DIRECTORY_RETURNED_BARE_PARTIAL_RESULT');
    } catch (error) {
      if (!(error instanceof PersonReadUnavailableError)) throw error;
      check('runtime legacy directory throws typed real SQLSTATE', '42501', error.diagnostic.sqlstate);
      check('runtime legacy directory retains the nonperson profile in its partial result', 1,
        z.object({ profiles: z.array(row) }).parse(error.partialResult).profiles.length);
    }
    local.write('grant execute on function public.has_person_read_candidates(text[],text[],text,text[]) to service_role');
    const signature = 'public.find_nonperson_entity_register_names(text[],text)';
    const functionSql = `select to_jsonb(pg_get_functiondef(${literal(signature)}::regprocedure))`;
    const originalDefinition = z.string().parse(local.read(functionSql, 'postgres'));
    const reversedDefinition = originalDefinition.replace('order by n.normalized_name,n.identity_key',
      'order by n.normalized_name desc,n.identity_key desc');
    check('order probe reverses real PostgreSQL order without changing its row shape', true, reversedDefinition !== originalDefinition);
    try {
      local.write(reversedDefinition);
      const names = ['economic freedom fighters', 'example mining ltd'];
      const raw = rows.parse(local.read(`select coalesce(jsonb_agg(r),'[]'::jsonb) from public.find_nonperson_entity_register_names(${encode(names)},null) r`));
      check('real nonperson probe deliberately emits reverse lexical rows', [...names].reverse(), raw.map(value => value.normalized_name));
      const result = await createEntityEvidenceRepository(local.db).findRegisterReferencesResult(names, null);
      check('application keeps the exact nonperson-only database order and fields', raw, result.rows);
    } finally {
      local.write(originalDefinition);
      check('order probe restores exact function definition', originalDefinition, local.read(functionSql, 'postgres'));
    }
    const sharedAclSql = "select to_jsonb(relacl) from pg_class where oid='public.entity_register_names'::regclass";
    const sharedAcl = local.read(sharedAclSql, 'postgres');
    try {
      local.write('revoke select on public.entity_register_names from service_role');
      for (const [path, operation] of [['directory', () => searchRuntimeDirectoryProfilesResult(local.db, 'Economic Freedom Fighters')],
        ['query', () => loadQueryEntityEvidenceResult(local.db, 'Economic Freedom Fighters')]] as const) {
        try {
          await operation();
          throw new Error('SHARED_FAILURE_RETURNED_A_PERSON_RESULT:' + path);
        } catch (error) {
          if (!(error instanceof Error) || error instanceof PersonReadUnavailableError
            || error.message.startsWith('SHARED_FAILURE_RETURNED')) throw error;
          check('real shared-table failure propagates independently of person diagnostics: ' + path, true,
            error.message.length > 0, 'revoke SELECT on entity_register_names; runtime ' + path);
        }
      }
    } finally {
      local.write('grant select on public.entity_register_names to service_role');
      check('shared error control restores exact table ACL', sharedAcl, local.read(sharedAclSql, 'postgres'));
    }
    async function withPersonReadLock<T>(operation: () => Promise<T>): Promise<T> {
      const lockSql = "BEGIN;SET LOCAL idle_in_transaction_session_timeout='20s';"
        + "LOCK TABLE public.entity_person_name_surfaces IN ACCESS EXCLUSIVE MODE;SELECT 'TASK1_PERSON_LOCK_HELD';";
      local.trace.push({ sql: lockSql, readOnly: false, role: 'postgres' });
      const lock = spawn('/usr/bin/docker', [...docker, 'exec', '-i', CONTAINER, 'psql', '-X', '-qAt', '-U', 'postgres', '-d', DATABASE,
        '-v', 'ON_ERROR_STOP=1'], { stdio: ['pipe', 'pipe', 'pipe'] });
      let lockOutput = '', lockError = '';
      let announceLock: () => void = () => undefined;
      const lockHeld = new Promise<void>(done => { announceLock = done; });
      lock.stdout.on('data', (chunk: Buffer) => { lockOutput += chunk.toString(); if (lockOutput.includes('TASK1_PERSON_LOCK_HELD')) announceLock(); });
      lock.stderr.on('data', (chunk: Buffer) => { lockError += chunk.toString(); });
      const lockFinished = new Promise<void>((done, reject) => {
        lock.on('error', reject);
        lock.on('close', code => code === 0 ? done() : reject(new Error('REAL_PERSON_LOCK_FAILED:' + lockError)));
      });
      lock.stdin.write(lockSql + '\n');
      try {
        await Promise.race([lockHeld, lockFinished.then(() => { throw new Error('PERSON_LOCK_NOT_ANNOUNCED'); })]);
        return await operation();
      } finally {
        lock.stdin.end('ROLLBACK;\n');
        await lockFinished;
        await local.drainReads();
      }
    }
    const pendingQuery = await withPersonReadLock(() => loadQueryEntityEvidenceResult(local.db, 'Economic Freedom Fighters'));
    const pendingDirectory = await withPersonReadLock(() => searchRuntimeDirectoryProfilesResult(local.db, 'Economic Freedom Fighters'));
    const deadline = z.object({ sqlstate: z.null(), message: z.literal('PERSON_READ_DEADLINE_EXCEEDED'), reader: z.string() });
    check('genuinely pending query has an accessible deadline diagnostic with unknown SQLSTATE', null, deadline.parse(pendingQuery.personDiagnostic).sqlstate);
    check('genuinely pending directory has an accessible deadline diagnostic with unknown SQLSTATE', null, deadline.parse(pendingDirectory.personDiagnostic).sqlstate);
    check('pending query publishes only completed application bundles', [], pendingQuery.bundles);
    check('pending directory publishes only completed application profiles', [], pendingDirectory.profiles);
    status = 'PASSED';
  } catch (error) {
    failure = error instanceof Error ? error.message : 'RUNTIME_RESULT_SCENARIO_FAILED';
    throw error;
  } finally {
    await local.drainReads();
    await local.closeReadSession();
    local.write('grant execute on function public.has_person_read_candidates(text[],text[],text,text[]) to service_role');
    check('runtime result control restores exact helper ACL', originalAcl, local.read(aclSql, 'postgres'));
    check('runtime result control changes no persisted rows', originalState, snapshot(local));
    if (featureFlag === undefined) delete process.env.ENTITY_DISCOVERY_ENABLED;
    else process.env.ENTITY_DISCOVERY_ENABLED = featureFlag;
    writeFileSync(target, JSON.stringify({ status, failure, scope: 'Exact-restored own disposable DB; actual runtime facades and genuine budgets',
      migrationSha256: config.approvedMigrationSha256, environment: { container: CONTAINER, database: local.database, network: 'none' },
      checks, sqlTrace: local.trace }, null, 2) + '\n');
  }
  return { status, target, checks };
}

/** A separate empty database establishes HEAD semantics without a baseline restore or clone. */
export async function runTask1HeadAmbiguityPg(config: Task1ReadinessPgConfig) {
  if (config.databaseName !== 'task1_bounded_head_control_20261019' || !config.applyReviewedSchema) {
    throw new Error('FRESH_HEAD_CONTROL_DATABASE_AND_REVIEWED_SCHEMA_REQUIRED');
  }
  const target = join(EVIDENCE_DIRECTORY, 'head-ambiguity.json');
  if (existsSync(target)) throw new Error('HEAD_AMBIGUITY_EVIDENCE_ALREADY_EXISTS');
  const local = await createTask1ReadinessPgTransport(config);
  const checks: Check[] = [];
  const check = (name: string, query: string, expected: unknown, actual: unknown) => {
    const matches = stableJson(expected) === stableJson(actual);
    checks.push({ name, query, expected, actual, result: matches ? 'PASS' : 'FAIL' });
    if (!matches) throw new Error('HEAD_AMBIGUITY_CHECK_FAILED:' + name);
  };
  let status: 'PARTIAL' | 'PASSED' = 'PARTIAL';
  try {
    bootstrapTask1ReadinessPrerequisites(local);
    const now = Date.now();
    const raw = `<h1>Political Party List</h1><div class="page-content"><table><thead><tr><th>Political parties currently in Parliament</th></tr></thead>
      <tbody><tr><td>Example Civic Party (Alex Example)</td><td><a href="https://example.invalid">https://example.invalid</a></td></tr></tbody></table></div>`;
    const capture: OrganizationCapture = { kind: 'parliament_parties', raw,
      sourceUrl: 'https://www.parliament.gov.za/political-party-list', sourceSha256: sha256(raw),
      retrievedAt: new Date(now - 60000).toISOString() };
    const collection = buildOrganizationCollection(prepareOrganizationArchive([capture], [], now), now);
    await publishOrganizations(local.db, collection, now);
    const identity = organizationCollectionIdentities(collection, now)[0];
    check('synthetic party alias passes existing archive verifier', 'organizationCollectionIdentities(collection)',
      ['Alex Example'], [...identity.aliases]);
    const competitorId = 'f9300000-0000-4000-8000-000000000001';
    const insert = `insert into public.entities(id,name,slug,type,metadata) values(${literal(competitorId)}::uuid,
      'Alex Example','task1-unbound-alex-example','person','{}'::jsonb)`;
    local.write(insert);
    const canonicalSql = `select coalesce(jsonb_agg(r),'[]'::jsonb) from public.find_entity_canonical_identities(${literal(identity.identityKey)},'alex example') r`;
    const canonicalSchema = z.array(z.object({ id: z.uuid(), name: z.string(), type: z.string(), authority_keys: z.array(z.string()) }));
    const headCanonicals = canonicalSchema.parse(local.read(canonicalSql));
    check('HEAD SQL returns person as competing canonical owner', canonicalSql,
      [identity.canonicalId, competitorId].sort(), headCanonicals.map(owner => owner.id).sort());
    const organizationModule = readFileSync(resolve('lib/entities/connectors/organizations.ts'), 'utf8');
    const headModule = execFileSync('/usr/bin/git', ['show', 'HEAD:lib/entities/connectors/organizations.ts'], { encoding: 'utf8' });
    check('profile verifier source is identical to HEAD', 'git show HEAD:lib/entities/connectors/organizations.ts', sha256(headModule), sha256(organizationModule));
    const source: IdentitySource = { snapshot: collection.snapshot, receipt: collection.receipt, policy: ORGANIZATION_POLICY,
      organizationCollection: collection, recordId: identity.canonicalId,
      existing: headCanonicals.map(owner => ({ id: owner.id, name: owner.name, type: owner.type, authorityKeys: owner.authority_keys })) };
    check('HEAD verifier withholds ambiguous party profile', 'projectOrganizationSource(source,now)', null, projectOrganizationSource(source, now));
    const headContextSql = `select public.load_entity_query_context_v2(array['alex example'],array['alex','example'],array[]::text[],array[]::text[])`;
    const headContext = z.object({ canonicals: z.array(z.object({ identityKey: z.string(), rows: canonicalSchema })) }).parse(local.read(headContextSql));
    check('HEAD snapshot includes the competing person', headContextSql, [identity.canonicalId, competitorId].sort(),
      headContext.canonicals.find(context => context.identityKey === identity.identityKey)?.rows.map(owner => owner.id).sort());
    const migration = readFileSync(resolve('supabase/migrations/20261017010000_general_person_identity_evidence.sql'), 'utf8');
    if (sha256(migration) !== config.approvedMigrationSha256) throw new Error('REVIEWED_STRUCTURAL_MIGRATION_HASH_CHANGED');
    local.write(migration);
    const correctedCanonicals = canonicalSchema.parse(local.read(canonicalSql));
    check('corrected SQL exactly preserves HEAD competing rows', canonicalSql, headCanonicals, correctedCanonicals);
    const direct = await createEntityEvidenceRepository(local.db).loadIdentitySourceResult(identity.identityKey);
    check('direct keyed application lookup retains an ambiguity context', 'loadIdentitySourceResult(' + identity.identityKey + ')', true, direct.source !== null);
    check('direct application lookup withholds ambiguous party profile', 'projectOrganizationSource(keyed source)',
      null, direct.source ? projectOrganizationSource(direct.source, Date.now()) : 'MISSING_AMBIGUITY_CONTEXT');
    check('direct application directory withholds ambiguous party', 'searchDirectoryProfilesResult(Alex Example)', [],
      (await createEntityEvidenceRepository(local.db).searchDirectoryProfilesResult('Alex Example', Date.now())).profiles);
    const repository = createEntityEvidenceRepository(local.db);
    await repository.prefetchQuery('Alex Example');
    const snapshotResult = await repository.loadIdentitySourcesForNameResult(identity.name, 50);
    check('snapshot parser preserves ambiguity and withholds party', 'prefetchQuery(Alex Example); loadIdentitySourcesForNameResult(Alex Example)',
      [null], snapshotResult.sources.map(value => projectOrganizationSource(value, Date.now())));
    status = 'PASSED';
    return { status, target, checks };
  } finally {
    mkdirSync(EVIDENCE_DIRECTORY, { recursive: true });
    writeFileSync(target, JSON.stringify({ status, scope: 'Fresh synthetic HEAD SQL/profile control; no baseline or clone',
      migrationSha256: config.approvedMigrationSha256, environment: { container: CONTAINER, database: local.database, network: 'none' },
      checks, sqlTrace: local.trace }, null, 2) + '\n');
  }
}
