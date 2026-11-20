#!/usr/bin/env python3
"""Verify connection storage in a fresh database inside a networkless local container."""
import argparse
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from datetime import datetime, timedelta, timezone
import hashlib
import json
from pathlib import Path
import subprocess
import time
import uuid

DOCKER = ['/usr/bin/docker', '--host', 'unix:///var/run/docker.sock']
ROOT = Path(__file__).resolve().parent.parent
MIGRATIONS = [
    '20261011235649_entity_discovery_internal_staging.sql',
    '20261012053121_entity_register_evidence.sql',
    '20261013120000_entity_connections.sql',
]


def quote(value):
    return "'" + str(value).replace("'", "''") + "'"


def stable_json(value):
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(',', ':'))


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--container', required=True)
    args = parser.parse_args()
    network = subprocess.check_output([*DOCKER, 'inspect', '--format', '{{.HostConfig.NetworkMode}}', args.container], text=True).strip()
    if network != 'none' or not args.container.startswith('openpulse-entity-connections-review-'):
        raise RuntimeError('OWNED_NETWORKLESS_CONTAINER_REQUIRED')
    database = 'connections_' + uuid.uuid4().hex
    subprocess.run([*DOCKER, 'exec', args.container, 'createdb', '-U', 'postgres', database], check=True)
    checks = []

    def sql(statement, expected_error=None):
        result = subprocess.run([*DOCKER, 'exec', '-i', args.container, 'psql', '-U', 'postgres', '-d', database,
            '-qAt', '-v', 'ON_ERROR_STOP=1'], input=statement, text=True, capture_output=True)
        if expected_error:
            if not result.returncode or expected_error not in result.stderr:
                raise AssertionError((expected_error, result.stdout, result.stderr))
            return result.stderr
        if result.returncode:
            raise RuntimeError(result.stderr)
        return result.stdout.strip()

    def check(label, condition):
        if not condition:
            raise AssertionError(label)
        checks.append(label)
        print('PASS ' + label, flush=True)

    def rpc(function, value, expected_error=None):
        return sql('set role service_role; select public.' + function + '(' + quote(stable_json(value)) + '::jsonb);', expected_error)

    def seed(identity):
        snapshot = identity['snapshot']
        receipt = identity['receipt']
        collection = {'raw': 'synthetic-dated-source', 'snapshot': snapshot, 'receipt': receipt}
        names = [{'identityKey': digest(stable_json([snapshot['registerId'], record['authorityId']])),
            'recordId': record['recordId'], 'normalizedName': record['name'].lower()} for record in snapshot['records']]
        return sql('set role service_role; select public.store_entity_register(' + quote(stable_json(collection))
            + '::jsonb,' + quote(stable_json(names)) + '::jsonb);')

    def lookup(key, limit=20, cursor=None):
        statement = 'set role service_role; select coalesce(jsonb_agg(to_jsonb(r)),'
        statement += "'[]'::jsonb) from public.lookup_entity_evidence(array[" + quote(key) + '],' + str(limit)
        statement += ',' + ('NULL' if cursor is None else quote(cursor)) + ') r;'
        return json.loads(sql(statement))

    try:
        sql("""
          do $$ begin
            if not exists(select 1 from pg_roles where rolname='anon') then create role anon; end if;
            if not exists(select 1 from pg_roles where rolname='authenticated') then create role authenticated; end if;
            if not exists(select 1 from pg_roles where rolname='service_role') then create role service_role bypassrls; end if;
          end $$;
          create table entities(id uuid primary key,name text,type text,metadata jsonb);
          create table articles(id uuid primary key,title text,content text,url text,published_at timestamptz,platform text);
          create table knowledge_chunks(id uuid primary key,content text,source_url text,published_at timestamptz,page_start integer,page_end integer);
          create table pmg_content(id uuid primary key,title text,body text,source_url text,published_at timestamptz);
          grant select on entities,articles,knowledge_chunks,pmg_content to service_role;
        """)
        for migration in MIGRATIONS:
            sql((ROOT / 'supabase/migrations' / migration).read_text())
        javascript = """
          import {connectionFixtures,sourceFixture} from './__tests__/fixtures/entity-connections/cases';
          import {buildEvidenceConnection} from './lib/entities/connections';
          const f=connectionFixtures();
          const sources=['articles','knowledge_chunks','pmg_content'].map((table,index)=>{
            const s=sourceFixture(table,f.now,index+1,1399);
            return {...s,connection:buildEvidenceConnection(s.observation,f.binding.identityKey,[f.identity],f.now)};
          });
          console.log(JSON.stringify({...f,sources}));
        """
        fixture = json.loads(subprocess.check_output([str(ROOT / 'node_modules/.bin/tsx'), '-e', javascript], cwd=ROOT, text=True))
        binding = fixture['binding']
        key = binding['identityKey']
        entity_id = binding['entityId']
        sql('insert into entities values(' + quote(entity_id) + ",'Zoë Dlamini','person',"
            + quote(stable_json({'authorityKeys': [key]})) + '::jsonb);')
        seed(fixture['identity'])
        check('canonical source projection includes its established authority key',
            key in sql('set role service_role; select authority_keys from find_entity_canonical_identities(' + quote(key) + ",'Zoë Dlamini');"))
        sql("update entities set metadata='{}'::jsonb;")
        rpc('store_authority_binding', binding, 'CANONICAL_AUTHORITY_PROOF_REQUIRED')
        check('a matching name alone cannot authorize a canonical binding', sql('select count(*) from entity_authority_bindings;') == '0')
        sql('update entities set metadata=' + quote(stable_json({'authorityKeys': [key]})) + '::jsonb;')
        with ThreadPoolExecutor(max_workers=2) as pool:
            receipts = list(pool.map(lambda _: json.loads(rpc('store_authority_binding', binding)), range(2)))
        check('simultaneous authority replay inserts once', sum(receipt['inserted'] for receipt in receipts) == 1
            and sum(receipt['unchanged'] for receipt in receipts) == 1)
        check('authority exact replay', json.loads(rpc('store_authority_binding', binding)) == {'inserted': 0, 'unchanged': 1})
        conflict = {**binding, 'entityId': '22222222-2222-4222-8222-222222222222'}
        conflict['id'] = digest(stable_json([key, conflict['entityId']]))
        rpc('store_authority_binding', conflict, 'CONFLICTING_AUTHORITY_BINDING')
        checks.append('different canonical ID rejected even with unchanged evidence')
        for field in ['sourceUrl', 'sourceSha256', 'recordText', 'asOf']:
            changed = deepcopy(binding)
            changed['evidence'][field] += '-changed'
            rpc('store_authority_binding', changed, 'CONFLICTING_AUTHORITY_BINDING')
        checks.append('all binding evidence participates in exact replay')
        for source in fixture['sources']:
            row = source['row']
            if source['table'] == 'articles':
                sql('insert into articles values(' + ','.join(quote(row.get(field, '')) for field in ['id','title','content','url','published_at','platform']) + ');')
            elif source['table'] == 'pmg_content':
                sql('insert into pmg_content values(' + ','.join(quote(row.get(field, '')) for field in ['id','title','body','source_url','published_at']) + ');')
            else:
                sql('insert into knowledge_chunks values(' + ','.join([quote(row['id']),quote(row['content']),quote(row['source_url']),quote(row['published_at']),str(row['page_start']),str(row['page_end'])]) + ');')
            observation = source['observation']
            rpc('stage_entity_discovery_observations', [observation])
            connection = source['connection']
            check(source['table'] + ' real window ID hash matches',
                sql('set role service_role; select check_source_record_hash(' + quote(source['table']) + ','
                    + quote(observation['sourceRecordId']) + ',' + quote(observation['sourceSha256']) + ');') == 't')
            check(source['table'] + ' accepted connection insert',
                json.loads(rpc('store_evidence_connections', [connection]))['inserted'] == 1)
        evidence = fixture['sources'][1]['connection']
        check('evidence exact replay', json.loads(rpc('store_evidence_connections', [evidence]))['unchanged'] == 1)
        for field in ['sourceUrl', 'publishedAt', 'pageStart', 'pageEnd']:
            changed = {**evidence, field: 99 if field.startswith('page') else evidence[field] + '-changed'}
            rpc('store_evidence_connections', [changed], 'EVIDENCE_REPLAY_CONFLICT')
        checks.append('citation URL, date and both physical pages participate in replay')
        rows = lookup(key, 1)
        check('reader returns a bounded page plus one lookahead', len(rows) == 2)
        cursor = rows[0]['published_at'] + '|' + rows[0]['id']
        second = lookup(key, 1, cursor)
        check('second page is nonempty and advances', len(second) == 2 and second[0]['id'] != rows[0]['id'])
        third = lookup(key, 1, second[0]['published_at'] + '|' + second[0]['id'])
        check('third page is terminal without duplicates', len(third) == 1 and len({rows[0]['id'], second[0]['id'], third[0]['id']}) == 3)
        check('Unicode context span roundtrip', lookup(key)[1]['payload']['name'] == 'Zoë Dlamini')
        rpc('store_evidence_connections', [evidence] * 501, 'INVALID_EVIDENCE_BATCH')
        checks.append('batch limit enforced')
        sql('set role service_role; select * from lookup_entity_evidence(array[' + quote(key) + "],1,'invalid');", 'INVALID_EVIDENCE_CURSOR')
        sql('set role service_role; select * from lookup_entity_evidence(array[]::text[],1,null);', 'INVALID_EVIDENCE_LOOKUP')
        checks.append('invalid keys and cursors refused')
        for role in ['anon', 'authenticated']:
            for table in ['entity_authority_bindings','entity_evidence_connections']:
                sql('set role ' + role + '; select * from ' + table + ';', 'permission denied')
            for function, value in [('store_authority_binding',binding),('store_evidence_connections',[])]:
                sql('set role ' + role + '; select ' + function + '(' + quote(stable_json(value)) + '::jsonb);', 'permission denied')
            sql('set role ' + role + '; select * from lookup_entity_evidence(array[' + quote(key) + '],1,null);', 'permission denied')
            checks.append(role + ' denied both tables, both writers and the raw reader')
        sql("update entity_authority_bindings set entity_id='22222222-2222-4222-8222-222222222222';", 'IMMUTABLE_ENTITY_CONNECTION')
        sql('delete from entity_evidence_connections;', 'IMMUTABLE_ENTITY_CONNECTION')
        checks.append('direct administrative updates and deletes refused')
        # New register heads revoke every binding in their namespace, even bindings from older versions.
        later = deepcopy(fixture['identity'])
        later['snapshot']['retrievedAt'] = datetime.now(timezone.utc).isoformat()
        later['snapshot']['asOf'] = later['snapshot']['retrievedAt']
        later['receipt']['retrievedAt'] = later['snapshot']['retrievedAt']
        later['receipt']['asOf'] = later['snapshot']['asOf']
        later['receipt']['snapshotSha256'] = digest(stable_json(later['snapshot']))
        seed(later)
        sql("update entity_register_heads set revoked=true where register_id='za-parliament-members';")
        check('revoked newer register head hides older bindings', lookup(key) == [])
        sql("update entity_register_heads set revoked=false where register_id='za-parliament-members';")
        check('fresh newer version retains existing authority links', len(lookup(key)) == 3)
        sql("update entity_register_heads set observed_at=now()-interval '8 days';")
        check('stale register heads cannot supply evidence', lookup(key) == [])
        sql('update entity_register_heads set observed_at=now();')
        # Publication and source deletion/change checks cover the real source ID syntax.
        source = fixture['sources'][0]
        row_id = source['row']['id']
        sql('update articles set platform=' + quote('twitter') + ' where id=' + quote(row_id) + ';')
        check('other article platforms cannot become RSS evidence', sql('select check_source_record_hash('
            + quote('articles') + ',' + quote(source['observation']['sourceRecordId']) + ',' + quote(source['observation']['sourceSha256']) + ');') == 'f')
        sql("update articles set platform='rss',content='Corrected identification' where id=" + quote(row_id) + ';')
        check('changed article content is stale', sql('select check_source_record_hash(' + quote('articles') + ','
            + quote(source['observation']['sourceRecordId']) + ',' + quote(source['observation']['sourceSha256']) + ');') == 'f')
        sql('delete from articles where id=' + quote(row_id) + ';')
        check('deleted article is stale', sql('select check_source_record_hash(' + quote('articles') + ','
            + quote(source['observation']['sourceRecordId']) + ',' + quote(source['observation']['sourceSha256']) + ');') == 'f')
        # Scale fixtures use the same real source-bound record shape, then race two writes.
        template = fixture['sources'][1]
        base_observation = template['observation']
        base_connection = template['connection']
        published = datetime.fromisoformat(base_observation['publishedAt'].replace('Z','+00:00'))
        sql("update entity_register_heads set version_id=" + quote(binding['versionId']) + ';')
        batch_size = 250
        started = time.monotonic()
        pending_connections = []
        for offset in range(0, 10000, batch_size):
            sources, observations, connections = [], [], []
            for index in range(offset, offset + batch_size):
                source_id = '44444444-4444-4444-8444-' + format(index + 1, '012x')
                date = (published - timedelta(seconds=index)).isoformat(timespec='milliseconds').replace('+00:00','Z')
                url = 'https://source.test/' + source_id
                observation = {**base_observation,'sourceRecordId':source_id + ':1000','sourceUrl':url,'publishedAt':date}
                observation['id'] = digest(stable_json(['entity-discovery-v1','knowledge_chunks',observation['sourceRecordId'],
                    observation['sourceSha256'],observation['contentSha256'],observation['start'],observation['end'],observation['extractionVersion']]))
                connection = {**base_connection,'observationId':observation['id'],'sourceRecordId':observation['sourceRecordId'],'sourceUrl':url,'publishedAt':date}
                connection['id'] = digest(stable_json([observation['id'],key]))
                sources.append({'id':source_id,'content':template['row']['content'],'source_url':url,'published_at':date,'page_start':7,'page_end':8})
                observations.append(observation)
                connections.append(connection)
            sql('insert into knowledge_chunks select * from jsonb_to_recordset(' + quote(stable_json(sources))
                + '::jsonb) as x(id uuid,content text,source_url text,published_at timestamptz,page_start integer,page_end integer);')
            rpc('stage_entity_discovery_observations', observations)
            if offset == 0:
                pending_connections = connections[:3]
                with ThreadPoolExecutor(max_workers=2) as pool:
                    outputs = list(pool.map(lambda _: json.loads(rpc('store_evidence_connections',[connections[0]])), range(2)))
                check('simultaneous evidence replay inserts once', sum(result['inserted'] for result in outputs) == 1 and sum(result['unchanged'] for result in outputs) == 1)
                bad = {**connections[1],'spanStart':0}
                count = sql('select count(*) from entity_evidence_connections;')
                rpc('store_evidence_connections',[connections[2],bad],'CONNECTION_OBSERVATION_MISMATCH')
                check('a partially invalid batch rolls back every new row', sql('select count(*) from entity_evidence_connections;') == count)
            rpc('store_evidence_connections', connections)
        check('10,000 complete connections published locally', sql('select count(*) from entity_evidence_connections;') == '10003')
        check('10,000 observation references remain exact', sql("""
          select count(*) from entity_evidence_connections c join entity_discovery_observations o on o.id=c.observation_id
          where c.body->>'contentSha256'=o.payload->>'contentSha256'
            and substring(o.payload->>'text' from (c.body->>'spanStart')::integer+1
              for (c.body->>'spanEnd')::integer-(c.body->>'spanStart')::integer)=c.body->>'name';
        """) == '10003')
        with ThreadPoolExecutor(max_workers=2) as pool:
            changed = {**pending_connections[0], 'sourceUrl': 'https://changed.test/'}
            def competing(value):
                result = subprocess.run([*DOCKER,'exec','-i',args.container,'psql','-U','postgres','-d',database,'-qAt','-v','ON_ERROR_STOP=1'],
                    input='set role service_role; select store_evidence_connections(' + quote(stable_json([value])) + '::jsonb);',text=True,capture_output=True)
                return result
            outputs = list(pool.map(competing,[pending_connections[0],changed]))
        check('conflicting replay cannot replace a source citation', sum(result.returncode == 0 for result in outputs) == 1 and
            any('EVIDENCE_REPLAY_CONFLICT' in result.stderr for result in outputs))
        plan = sql('explain (analyze,format json) select id from entity_evidence_connections where identity_key=' + quote(key) + ' order by published_at desc,id limit 6;')
        check('ordered lookup uses the evidence index at 10,000 rows', 'entity_evidence_connections_identity_idx' in plan)
        print(json.dumps({'checks_passed':len(checks),'checks':checks,'scale_records':10000,
            'scale_seconds':round(time.monotonic()-started,3),'production_writes':0}))
        return 0
    finally:
        subprocess.run([*DOCKER,'exec',args.container,'dropdb','-U','postgres',database],check=True)


if __name__ == '__main__':
    raise SystemExit(main())
