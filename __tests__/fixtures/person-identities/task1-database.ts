import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createClient } from '@supabase/supabase-js';
import { literal, jsonLiteral } from '../institution-acceptance/database';

const docker = ['--host', 'unix:///var/run/docker.sock'];
const scalarFunctions = new Set(['publish_person_identities', 'list_published_person_identities',
  'list_readable_person_identities', 'person_publication_readiness',
  'load_entity_query_context_v2', 'stage_entity_discovery_observations', 'store_evidence_connections',
  'find_person_entity_register_names_result', 'search_person_entity_directory_result', 'lookup_person_entity_evidence_result']);
const functions = new Set([...scalarFunctions, 'find_entity_register_names', 'find_entity_canonical_identities',
  'search_entity_directory', 'lookup_entity_evidence', 'find_nonperson_entity_register_names',
  'search_nonperson_entity_directory', 'lookup_nonperson_entity_evidence']);
const tables = new Set(['entities', 'entity_register_heads', 'entity_register_versions', 'entity_authority_bindings']);

/** This runner never creates a database or applies a migration. Scenario writes require the explicit gate. */
export function task1Database() {
  if (process.env.PERSON_TASK1_AUTHORIZED_SCENARIO !== 'isolated-synthetic-mechanics') throw new Error('TASK1_SCENARIO_WRITE_AUTHORIZATION_REQUIRED');
  if (process.env.PERSON_TASK1_PERSISTED_GATE !== 'regenerated-clone-approved') throw new Error('REGENERATED_CLONE_APPROVAL_REQUIRED');
  const container = process.env.PERSON_TASK1_TEST_CONTAINER ?? '';
  const database = process.env.PERSON_TASK1_TEST_DATABASE ?? '';
  if (!/^openpulse-entity-task1-[a-z0-9-]+$/u.test(container) || !/^task1_[a-z0-9_]+$/u.test(database)
    || ['task1_bounded_fresh_20261019', 'task1_bounded_head_control_20261019'].includes(database)) {
    throw new Error('EXCLUSIVE_APPROVED_TASK1_CLONE_TARGET_REQUIRED');
  }
  const info = JSON.parse(execFileSync('/usr/bin/docker', [...docker, 'inspect', container], { encoding: 'utf8' }))[0];
  if (info.HostConfig.NetworkMode !== 'none' || info.HostConfig.Binds?.length || info.Mounts.length
    || info.Config.Labels['openpulse.phase37-task1'] !== 'true' || Object.keys(info.HostConfig.PortBindings ?? {}).length) {
    throw new Error('ISOLATED_TASK1_FIXTURE_REQUIRED');
  }
  const admin = (sql: string) => execFileSync('/usr/bin/docker', [...docker, 'exec', '-i', container, 'psql', '-X', '-qAt',
    '-U', 'postgres', '-d', database, '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=verbose'], { input: sql, encoding: 'utf8', maxBuffer: 32_000_000 }).trim();
  if (admin("begin read only; select to_regprocedure('public.publish_person_identities(jsonb)') is not null and exists(select 1 from information_schema.columns where table_name='entity_publication_receipts' and column_name='publication_revision'); commit;") !== 't') {
    throw new Error('REVIEWED_PERSON_MIGRATION_NOT_APPLIED');
  }
  const reads: string[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input)), name = url.pathname.split('/').at(-1)!;
    if (url.origin !== 'https://task1-fixture.invalid') throw new Error('EXTERNAL_NETWORK_FORBIDDEN');
    reads.push(name);
    try {
      let sql: string;
      if (url.pathname.includes('/rpc/')) {
        if (!functions.has(name)) throw new Error('UNEXPECTED_TASK1_RPC:' + name);
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        const args = Object.entries(body).map(([key, value]) => {
          if (!/^p_[a-z_]+$/u.test(key)) throw new Error('INVALID_TASK1_ARGUMENT');
          let encoded: string;
          if (value === null) encoded = 'null';
          else if (Array.isArray(value) && value.every(item => typeof item === 'string')) encoded = 'ARRAY[' + value.map(literal).join(',') + ']::text[]';
          else if (typeof value === 'object') encoded = jsonLiteral(value);
          else if (typeof value === 'number' && Number.isSafeInteger(value)) encoded = String(value);
          else encoded = literal(String(value));
          return key + ' => ' + encoded;
        }).join(',');
        sql = scalarFunctions.has(name) ? `select to_jsonb(${name}(${args}))`
          : `select coalesce(jsonb_agg(row),'[]'::jsonb) from ${name}(${args}) row`;
      } else {
        if (!tables.has(name)) throw new Error('UNEXPECTED_TASK1_TABLE:' + name);
        const conditions: string[] = [];
        for (const [column, expression] of url.searchParams) {
          if (['select', 'limit', 'order'].includes(column)) continue;
          if (!/^[a-z_]+$/u.test(column) || !expression.startsWith('eq.')) throw new Error('INVALID_TASK1_FILTER');
          conditions.push(column + '=' + literal(expression.slice(3)));
        }
        const selected = url.searchParams.get('select') ?? '*', limit = Number(url.searchParams.get('limit') ?? 100);
        if (!/^(\*|[a-z_]+(,[a-z_]+)*)$/u.test(selected) || !Number.isInteger(limit) || limit < 1 || limit > 1001) throw new Error('INVALID_TASK1_SELECTION');
        sql = `select coalesce(jsonb_agg(row),'[]'::jsonb) from (select ${selected} from ${name} ${conditions.length ? 'where ' + conditions.join(' and ') : ''} limit ${limit}) row`;
      }
      const result = JSON.parse(admin('set role service_role;' + sql + ';')) as unknown;
      const headers = new Headers(init?.headers);
      return Response.json(headers.get('accept')?.includes('vnd.pgrst.object') && Array.isArray(result) ? result[0] ?? null : result);
    } catch (error) {
      const stderr = typeof error === 'object' && error !== null && 'stderr' in error && typeof error.stderr === 'string' ? error.stderr : '';
      const message = stderr.trim() || (error instanceof Error ? error.message : 'TASK1_DATABASE_ERROR');
      return Response.json({ code: /ERROR:\s+([A-Z0-9]{5}):/u.exec(message)?.[1] ?? 'LOCAL_SQL_FAILURE', message }, { status: 400 });
    }
  };
  return { admin, container, database, reads, db: createClient('https://task1-fixture.invalid', 'isolated-development',
    { global: { fetch: fetcher }, auth: { persistSession: false } }) };
}

/** Frozen metadata is read only; this never connects to or changes the reference database. */
export function regeneratedTask1BaselineMetadata() {
  const root = '/home/lunga/openpulse-evidence/phase37-task1-regenerated-baseline-20261018/';
  const counts: unknown = JSON.parse(readFileSync(root + 'persisted-baseline-counts.json', 'utf8'));
  const readers: unknown = JSON.parse(readFileSync(root + 'cohort-reader-summary.json', 'utf8'));
  if (!counts || typeof counts !== 'object' || !('baselineKind' in counts) || counts.baselineKind !== 'REGENERATED'
    || !('result' in counts) || !counts.result || typeof counts.result !== 'object' || !('counts' in counts.result)
    || !readers || typeof readers !== 'object' || !('capturedOutputs' in readers) || readers.capturedOutputs !== 236
    || !('capturedIdentities' in readers) || readers.capturedIdentities !== 19) throw new Error('FROZEN_REGENERATED_TASK1_METADATA_REQUIRED');
  return { counts: counts.result.counts, nonpersonIdentities: readers.capturedIdentities, serializations: readers.capturedOutputs };
}
