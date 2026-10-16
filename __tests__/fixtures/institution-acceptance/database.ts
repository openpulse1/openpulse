import { execFileSync, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';

export const literal = (value: string) => "'" + value.replace(/'/g, "''") + "'";
export const jsonLiteral = (value: unknown) => literal(JSON.stringify(value)) + '::jsonb';
const docker = ['--host', 'unix:///var/run/docker.sock'];
export function localDatabase() {
  const container = process.env.ENTITY_TEST_CONTAINER!;
  if (!container?.startsWith('openpulse-entity-lead-')) throw new Error('OWNED_TEST_CONTAINER_REQUIRED');
  const info = JSON.parse(execFileSync('/usr/bin/docker', [...docker, 'inspect', container], { encoding: 'utf8' }))[0];
  if (info.HostConfig.NetworkMode !== 'none' || info.HostConfig.Binds?.length || info.Mounts.some((mount: { Type: string }) => mount.Type !== 'tmpfs')) throw new Error('NETWORK_ISOLATED_CONTAINER_REQUIRED');
  const database = 'acceptance_' + randomUUID().replace(/-/g, '');
  execFileSync('/usr/bin/docker', [...docker, 'exec', container, 'createdb', '-U', 'postgres', database]);
  const psql = [...docker, 'exec', '-i', container, 'psql', '-X', '-qAt', '-U', 'postgres', '-d', database, '-v', 'ON_ERROR_STOP=1'];
  const admin = (sql: string) => execFileSync('/usr/bin/docker', psql, { input: sql, encoding: 'utf8', maxBuffer: 16_000_000 }).trim();
  const schema = readFileSync('supabase/migrations/20260306150813_initial_schema.sql', 'utf8');
  admin(`do $$ begin
    if not exists(select 1 from pg_roles where rolname='anon') then create role anon; end if;
    if not exists(select 1 from pg_roles where rolname='authenticated') then create role authenticated; end if;
    if not exists(select 1 from pg_roles where rolname='service_role') then create role service_role bypassrls; end if;
  end $$;` + schema.slice(schema.indexOf('CREATE TYPE entity_type'), schema.indexOf('CREATE TYPE content_source'))
    + schema.slice(schema.indexOf('CREATE TABLE entities ('), schema.indexOf('CREATE INDEX idx_entities_type')) + `
    create table articles(id uuid primary key,title text,content text,url text,published_at timestamptz,platform text);
    create table knowledge_chunks(id uuid primary key,content text,source_url text,published_at timestamptz,page_start integer,page_end integer);
    create table pmg_content(id uuid primary key,title text,body text,source_url text,published_at timestamptz);
    grant select,insert,update on entities to service_role;
    grant select on articles,knowledge_chunks,pmg_content to service_role;`);
  for (const file of ['20261011235649_entity_discovery_internal_staging.sql','20261012053121_entity_register_evidence.sql',
    '20261012124548_entity_discovery_scan_progress.sql','20261012125855_entity_directory_name_search.sql','20261013120000_entity_connections.sql','20261013150000_entity_publication.sql',
    '20261015120000_institution_register_publication.sql','20261016074836_organization_identity_publication.sql',
    '20261016134433_entity_query_context.sql','20261016135314_entity_connection_refresh_replay.sql',
    '20261016135804_entity_observation_metadata_version.sql','20261016141629_verified_entity_categories.sql',
    '20261016184335_entity_query_cached_archives.sql','20261016191209_entity_scan_capacity.sql',
    '20261016194140_entity_preview_read_budget.sql']) admin(readFileSync('supabase/migrations/' + file, 'utf8'));
  const child = spawn('/usr/bin/docker', psql, { stdio: ['pipe', 'pipe', 'pipe'] });
  const queue: Array<{ resolve(value: unknown): void; reject(error: Error): void }> = [];
  let stderr = '';
  let terminated:Error|null=null;
  child.stderr.on('data', data => { stderr += String(data); });
  child.on('exit', code => { if (code) {terminated=new Error(stderr);queue.splice(0).forEach(item => item.reject(terminated!));} });
  createInterface({ input: child.stdout }).on('line', line => {
    if (!line.trim()) return;
    const next = queue.shift();
    try { next?.resolve(JSON.parse(line)); } catch { next?.reject(new Error('INVALID_DATABASE_RESPONSE:' + line)); }
  });
  child.stdin.write('set role service_role;\n');
  const query = (sql: string) => new Promise<unknown>((resolve, reject) => {if(terminated){reject(terminated);return;}queue.push({ resolve, reject }); child.stdin.write(sql + ';\n'); });
  const tables = new Set(['entities','entity_discovery_scan_progress','entity_register_heads','entity_register_versions','entity_register_names','entity_authority_bindings','knowledge_chunks','articles','pmg_content']);
  const scalars = new Set(['advance_entity_discovery_scan','load_entity_query_context','load_entity_query_context_v2','publish_organization_identities','publish_institution_correction','store_evidence_connections','stage_entity_discovery_observations']);
  const functions = new Set([...scalars,'find_entity_register_names','find_entity_canonical_identities','lookup_entity_evidence','search_entity_directory']);
  const networkReads:string[]=[];
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input)); const name = url.pathname.split('/').at(-1)!;
    networkReads.push(name);
    let result: unknown;
    if (url.pathname.includes('/rpc/')) {
      if (!functions.has(name)) throw new Error('UNEXPECTED_RPC:' + name);
      const body = JSON.parse(String(init?.body));
      const args = Object.entries(body).map(([key, value]) => {
        if (!/^p_[a-z_]+$/.test(key)) throw new Error('INVALID_ARGUMENT');
        const encoded = value === null ? 'null' : Array.isArray(value) && value.every(v => typeof v === 'string')
          ? 'ARRAY[' + value.map(v => literal(v)).join(',') + ']::text[]'
          : typeof value === 'object' ? jsonLiteral(value) : typeof value === 'number' ? String(value) : literal(String(value));
        return key + ' => ' + encoded;
      }).join(',');
      result = await query(scalars.has(name) ? `select to_jsonb(${name}(${args}))` : `select coalesce(jsonb_agg(x),'[]'::jsonb) from ${name}(${args}) x`);
    } else {
      if (!tables.has(name)) throw new Error('UNEXPECTED_TABLE:' + name);
      const conditions: string[] = [];
      for (const [column, expression] of url.searchParams) {
        if (['select','limit','order','offset'].includes(column)) continue;
        if (!/^[a-z_]+$/.test(column)) throw new Error('INVALID_COLUMN');
        if (expression.startsWith('eq.')) conditions.push(column + '=' + literal(expression.slice(3)));
        else if(expression.startsWith('gt.'))conditions.push(column+'>'+literal(expression.slice(3)));
        else if (expression.startsWith('in.(')) conditions.push(column + ' in (' + expression.slice(4,-1).split(',').map(literal).join(',') + ')');
        else throw new Error('UNEXPECTED_FILTER');
      }
      const requestedOrder=url.searchParams.get('order'),requestedLimit=Number(url.searchParams.get('limit')??100);
      if(requestedOrder&&!/^[a-z_]+\.(asc|desc)$/.test(requestedOrder))throw new Error('INVALID_ORDER');
      if(!Number.isInteger(requestedLimit)||requestedLimit<1||requestedLimit>1001)throw new Error('INVALID_LIMIT');
      const order=requestedOrder?'order by '+requestedOrder.replace('.',' '):'';
      const offset=Number(url.searchParams.get('offset')??0);if(!Number.isInteger(offset)||offset<0||offset>10000)throw new Error('INVALID_OFFSET');
      const selected=(url.searchParams.get('select')??'*').replace(/\s/gu,'');if(!/^(\*|[a-z_]+(,[a-z_]+)*)$/.test(selected))throw new Error('INVALID_SELECTION');
      const rows = await query(`select coalesce(jsonb_agg(x),'[]'::jsonb) from (select ${selected} from ${name} ${conditions.length ? 'where '+conditions.join(' and ') : ''} ${order} limit ${requestedLimit} offset ${offset}) x`) as unknown[];
      const headers = new Headers(init?.headers);
      result = headers.get('accept')?.includes('vnd.pgrst.object') ? rows[0] ?? null : rows;
    }
    return Response.json(result);
  };
  const db = createClient('https://local-database.invalid', 'local-fixture', { global: { fetch: fetcher }, auth: { persistSession: false } });
  return { db, admin, database, networkReads, close: () => { child.stdin.end(); } };
}
