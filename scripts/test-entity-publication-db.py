#!/usr/bin/env python3
"""Exercise publication and its real CLI in disposable databases in an owned networkless container.
Capture clocks and implementation tokens are synthetic test controls. No production credentials are read.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
import hashlib
import json
from pathlib import Path
import subprocess
import tempfile
import time
import uuid

ROOT = Path(__file__).resolve().parent.parent
DOCKER = ['/usr/bin/docker', '--host', 'unix:///var/run/docker.sock']
MIGRATIONS = ['20261011235649_entity_discovery_internal_staging.sql',
              '20261012053121_entity_register_evidence.sql', '20261013120000_entity_connections.sql',
              '20261013150000_entity_publication.sql']


def stable(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':'))


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


def literal(value):
    return "'" + value.replace("'", "''") + "'"


def fixture(**options):
    code = "const {publicationFixture}=require('./__tests__/fixtures/entity-publication-publisher/cases.ts');const o=JSON.parse(require('node:fs').readFileSync(0,'utf8'));const f=publicationFixture(o);console.log(JSON.stringify({input:f.input,request:f.request,names:f.names}));"
    result = subprocess.run(['node', '--import', 'tsx', '-e', code], input=json.dumps(options), cwd=ROOT,
                            text=True, capture_output=True, check=True)
    return json.loads(result.stdout)


def rewrite(request, filename, mutate):
    rows = [json.loads(line) for line in request['files'][filename].splitlines()]
    mutate(rows)
    content = ''.join(stable(row) + '\n' for row in rows)
    request['files'][filename] = content
    request['manifest']['outputs']['files'][filename] = {'bytes': len(content.encode()), 'rows': len(rows), 'sha256': digest(content)}
    request['publicationHash'] = digest(stable({'manifest': request['manifest'], 'artifacts': request['manifest']['outputs']['files']}))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--container', required=True)
    args = parser.parse_args()
    info = json.loads(subprocess.check_output([*DOCKER, 'inspect', args.container], text=True))[0]
    if (not args.container.startswith('openpulse-entity-publication-test-') or info['HostConfig']['NetworkMode'] != 'none'
            or info['Config']['Labels'].get('openpulse.entity-publication-test') != 'true'
            or info['HostConfig'].get('Binds') or any(m['Type'] != 'tmpfs' for m in info['Mounts'])):
        raise RuntimeError('OWNED_NETWORKLESS_TEST_CONTAINER_REQUIRED')
    container = info['Id']
    databases = []
    checks = []
    database = None

    def command(sql):
        return subprocess.run([*DOCKER, 'exec', '-i', container, 'psql', '-X', '-U', 'postgres', '-d', database,
                               '-qAt', '-v', 'ON_ERROR_STOP=1'], input=sql, text=True, capture_output=True, timeout=120)

    def sql(statement, error=None):
        result = command(statement)
        if error:
            if result.returncode == 0 or error not in result.stderr:
                raise AssertionError((error, result.stdout, result.stderr))
            return result.stderr
        if result.returncode:
            raise RuntimeError(result.stderr)
        return result.stdout.strip()

    def check(label, condition=True):
        if not condition:
            raise AssertionError(label)
        checks.append(label)
        print('PASS ' + label, flush=True)

    def rpc(request, error=None):
        value = sql('set role service_role;select public.publish_entity_publication(' + literal(stable(request)) + '::jsonb);', error)
        return value if error else json.loads(value)

    def counts():
        return json.loads(sql("select jsonb_build_array((select count(*) from entities),(select count(*) from entity_authority_bindings),(select count(*) from entity_publication_binding_versions),(select count(*) from entity_publication_receipts));"))

    def canonical():
        return json.loads(sql("select coalesce(jsonb_agg(jsonb_build_object('id',id,'name',name,'type',type,'metadata',metadata) order by id),'[]') from entities;"))

    def seed(f):
        sql('set role service_role;select store_entity_register(' + literal(stable(f['request']['collection'])) + '::jsonb,' + literal(stable(f['names'])) + '::jsonb);')

    def bootstrap():
        nonlocal database
        database = 'publication_' + uuid.uuid4().hex
        databases.append(database)
        subprocess.run([*DOCKER, 'exec', container, 'createdb', '-U', 'postgres', database], check=True, capture_output=True)
        initial = (ROOT / 'supabase/migrations/20260306150813_initial_schema.sql').read_text()
        enum = initial[initial.index('CREATE TYPE entity_type'):initial.index('CREATE TYPE content_source')]
        table = initial[initial.index('CREATE TABLE entities ('):initial.index('CREATE INDEX idx_entities_type')]
        sql("""do $$ begin
          if not exists(select 1 from pg_roles where rolname='anon') then create role anon; end if;
          if not exists(select 1 from pg_roles where rolname='authenticated') then create role authenticated; end if;
          if not exists(select 1 from pg_roles where rolname='service_role') then create role service_role bypassrls; end if;
        end $$;""" + enum + table + """
          alter table entities enable row level security;
          create table articles(id uuid primary key,title text,content text,url text,published_at timestamptz,platform text);
          create table knowledge_chunks(id uuid primary key,content text,source_url text,published_at timestamptz,page_start integer,page_end integer);
          create table pmg_content(id uuid primary key,title text,body text,source_url text,published_at timestamptz);
          grant select,insert,update on entities to service_role;
          grant select on articles,knowledge_chunks,pmg_content to service_role;
        """)
        for migration in MIGRATIONS:
            sql((ROOT / 'supabase/migrations' / migration).read_text())

    def cli(arguments, script='publish-entity-publication.ts', discard=False):
        result = subprocess.run(['node', '--import', 'tsx', 'scripts/' + script, *arguments], cwd=ROOT,
                                text=True, stdout=subprocess.DEVNULL if discard else subprocess.PIPE,
                                stderr=subprocess.PIPE, timeout=120)
        if result.returncode:
            raise RuntimeError((arguments, result.stderr))
        return None if discard else json.loads(result.stdout)

    def cli_package(f, directory):
        directory.mkdir()
        captures = directory / 'captures'
        captures.mkdir()
        capture = deepcopy(f['input']['registerCaptures'][0])
        (captures / 'members.html').write_text(capture.pop('raw'))
        (captures / 'members.meta.json').write_text(json.dumps(capture))
        entities = directory / 'entities.json'
        entities.write_text(stable(f['input']['canonicalEntities']))
        out = directory / 'out'
        cli(['prepare', '--captures', str(captures), '--entities', str(entities), '--out', str(out)], 'prepare-entity-publication.ts')
        return out

    def race_writer(statement, request, expected_error):
        proc = subprocess.Popen([*DOCKER, 'exec', '-i', container, 'psql', '-X', '-U', 'postgres', '-d', database, '-qAt', '-v', 'ON_ERROR_STOP=1'],
                                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        proc.stdin.write("begin;" + statement + ";select 'writer_locked';select pg_sleep(1);commit;\n")
        proc.stdin.flush()
        if proc.stdout.readline().strip() != 'writer_locked':
            raise AssertionError('Writer did not establish its lock')
        rpc(request, expected_error)
        proc.stdin.close()
        if proc.wait(timeout=15):
            raise RuntimeError(proc.stderr.read())

    try:
        bootstrap()
        sql("insert into entities(id,name,slug,type,metadata) values('11111111-1111-4111-8111-111111111111','Mining','mining','industry',null);")
        f = fixture(canonical=canonical())
        seed(f)
        original = counts()
        rpc({'manifest': {'test': True}}, 'INVALID_PUBLICATION_INPUT')
        check('malformed manifest rejected before writes', counts() == original)
        altered = deepcopy(f['request'])
        altered['canonicalJson'] = '[]'
        rpc(altered, 'PUBLICATION_CANONICAL_PROOF_MISMATCH')
        check('canonical export remains hash-bound', counts() == original)
        altered = deepcopy(f['request'])
        altered['files']['catalog.jsonl'] = altered['files']['catalog.jsonl'].replace('Test Person One', 'Fake Person One')
        rpc(altered, 'PUBLICATION_CONTENT_MISMATCH')
        check('same-count artifact alteration rejected', counts() == original)
        forged = deepcopy(f['request'])
        rewrite(forged, 'catalog.jsonl', lambda rows: rows[0]['profile']['evidence'].update(recordText='Fabricated source'))
        rewrite(forged, 'bindings.jsonl', lambda rows: rows[0]['evidence'].update(recordText='Fabricated source'))
        rpc(forged, 'CANONICAL_AUTHORITY_PROOF_REQUIRED')
        check('late source-proof failure rolls back entities, bindings, version proof and receipt', counts() == original)
        sql("update entities set metadata='{}';")
        rpc(f['request'], 'PUBLICATION_CANONICAL_CHANGED')
        sql('update entities set metadata=null;')
        check('complete census detects changed existing metadata without overwriting it', counts() == original)
        sql('update entity_register_heads set revoked=true;')
        rpc(f['request'], 'PUBLICATION_REGISTER_CHANGED')
        sql('update entity_register_heads set revoked=false;')
        check('revoked register rejects publication', counts() == original)
        expired = deepcopy(f['request'])
        expired['manifest']['expiry'] = '2000-01-01T00:00:00.000Z'
        expired['publicationHash'] = digest(stable({'manifest': expired['manifest'], 'artifacts': expired['manifest']['outputs']['files']}))
        rpc(expired, 'PUBLICATION_EXPIRED')
        check('expired publication cannot write', counts() == original)
        oversized = deepcopy(f['request'])
        rewrite(oversized, 'bindings.jsonl', lambda rows: rows.extend([deepcopy(rows[0])] * 1000))
        rpc(oversized, 'INVALID_PUBLICATION_CENSUS')
        check('oversized binding batch rejected atomically', counts() == original)
        with ThreadPoolExecutor(max_workers=2) as pool:
            receipts = list(pool.map(lambda _: rpc(f['request']), range(2)))
        check('genuinely concurrent identical publishers commit once', sorted(r['replayed'] for r in receipts) == [False, True] and counts() == [3, 2, 2, 1])
        first = next(r for r in receipts if not r['replayed'])
        check('SQL and TypeScript deterministic UUIDs agree', first['entitiesInserted'] == 2 and first['bindingsInserted'] == 2)
        check('existing industry row and null metadata survive publication', next(row for row in canonical() if row['id'] == '11111111-1111-4111-8111-111111111111')['metadata'] is None)
        recovered = json.loads(sql('set role service_role;select get_publication_receipt(' + literal(f['request']['publicationHash']) + ');'))
        check('recovery retains exact manifest, original counts and database commit time', recovered == {**first, 'replayed': True})
        bad_replay = deepcopy(f['request'])
        bad_replay['collection']['raw'] += 'changed'
        rpc(bad_replay, 'PUBLICATION_REPLAY_CONFLICT')
        check('changed replay body rejected even with the same publication hash', counts() == [3, 2, 2, 1])
        sql("update entity_publication_receipts set entities_inserted=99;", 'IMMUTABLE_ENTITY_PUBLICATION')
        sql('delete from entity_publication_binding_versions;', 'IMMUTABLE_ENTITY_PUBLICATION')
        check('publication receipts and version proofs are immutable')
        for role in ['anon', 'authenticated']:
            sql('set role ' + role + ';select * from entity_publication_receipts;', 'permission denied')
            sql('set role ' + role + ';select publish_entity_publication(' + literal(stable(f['request'])) + '::jsonb);', 'permission denied')
            sql('set role ' + role + ';select get_publication_receipt(' + literal(f['request']['publicationHash']) + ');', 'permission denied')
            check(role + ' cannot read receipts or invoke publisher/recovery')
        old_bindings = sql('select jsonb_agg(body order by identity_key) from entity_authority_bindings;')
        later = fixture(canonical=canonical(), retrievedAt=f['request']['collection']['snapshot']['retrievedAt'].replace('Z', '+00:00'))
        # Same instant with different serialization must not manufacture a new live head.
        rpc(later['request'], 'PUBLICATION_REGISTER_CHANGED')
        check('unarchived register serialization cannot replace current proof')
        later = fixture(canonical=canonical(), now=int(time.time() * 1000) + 1_800_000)
        seed(later)
        second = rpc(later['request'])
        check('newer approved register reuses stable bindings and appends current version evidence', second['entitiesInserted'] == 0
              and second['bindingsInserted'] == 0 and second['bindingsReused'] == 2 and counts() == [3, 2, 4, 2])
        check('original authority proof is preserved', sql('select jsonb_agg(body order by identity_key) from entity_authority_bindings;') == old_bindings)
        third = fixture(canonical=canonical(), retrievedAt=later['request']['collection']['snapshot']['retrievedAt'], implementation=digest('different implementation control'))
        before = counts()
        race_writer("insert into entities(id,name,slug,type) values('22222222-2222-4222-8222-222222222222','Concurrent Person','concurrent','person')", third['request'], 'PUBLICATION_CANONICAL_CHANGED')
        check('concurrent ordinary canonical writer cannot bypass census comparison', counts() == [4, 2, 4, 2])
        sql("delete from entities where id='22222222-2222-4222-8222-222222222222';")
        race_writer('update entity_register_heads set revoked=true', third['request'], 'PUBLICATION_REGISTER_CHANGED')
        sql('update entity_register_heads set revoked=false;')
        check('concurrent revocation is observed before publication', counts() == before)
        with tempfile.TemporaryDirectory(prefix='entity-publication-db-cli-') as temp:
            out = cli_package(later, Path(temp) / 'recovery')
            verified = cli(['--dir', str(out)])
            execution = ['execute', '--dir', str(out), '--container', args.container, '--database', database]
            cli(execution, discard=True)
            recovered_cli = cli(['recover', '--hash', verified['publicationHash'], '--container', args.container, '--database', database])
            replay_cli = cli(execution)
            check('real CLI executes, loses its response, recovers and replays without duplicates', recovered_cli['receipt'] == replay_cli['receipt']
                  and recovered_cli['receipt']['bindingsReused'] == 2 and counts() == [3, 2, 6, 3])
        check('undated directory creates no historical evidence connections', sql('select count(*) from entity_evidence_connections;') == '0')
        bootstrap()
        sql("alter type entity_type add value 'context';")
        sql("insert into entities(id,name,slug,type,metadata) values('11111111-1111-4111-8111-111111111111','LGE 2026','lge-2026','context',null);")
        context_before = canonical()[0]
        context_fixture = fixture(canonical=canonical())
        seed(context_fixture)
        context_receipt = rpc(context_fixture['request'])
        check('existing context row participates in the frozen census without blocking publication', context_receipt['entitiesInserted'] == 2 and counts() == [3, 2, 2, 1])
        check('context identity and null metadata are preserved exactly', next(row for row in canonical() if row['id'] == context_before['id']) == context_before)
        for total in [449, 1000]:
            bootstrap()
            if total == 449:
                raw = (ROOT / '__tests__/fixtures/entity-discovery/parliament-members-capture.html').read_text()
                assert digest(raw) == '938ccdf333cfed61954a5be83e7d865fad919a899d43a9c5a3609dd310498ec8'
            else:
                members = [{'id': i + 10000, 'full_name': 'Synthetic Member ' + str(i).zfill(4), 'party': 'TEST', 'province': 'Gauteng', 'national': 0} for i in range(total)]
                raw = '<h1>All Members</h1><group-details members=\'' + json.dumps({'all': members}) + '\' member-count="1000"></group-details>'
            benchmark = fixture(raw=raw)
            seed(benchmark)
            with tempfile.TemporaryDirectory(prefix='entity-publication-scale-') as temp:
                out = cli_package(benchmark, Path(temp) / 'fixture')
                start = time.monotonic()
                result = cli(['execute', '--dir', str(out), '--container', args.container, '--database', database])
                elapsed = round(time.monotonic() - start, 3)
                check(str(total) + ' source records publish through real CLI and actual entity schema', result['receipt']['entitiesInserted'] == total
                      and result['receipt']['bindingsInserted'] == total and counts() == [total, total, total, 1])
                key = benchmark['names'][0]['identityKey']
                name = benchmark['request']['collection']['snapshot']['records'][0]['name']
                matches = sql('set role service_role;select count(*) from find_entity_canonical_identities(' + literal(key) + ',' + literal(name) + ');')
                check(str(total) + ' published identities are queryable through the shared canonical reader', matches == '1')
                print(json.dumps({'benchmarkRecords': total, 'seconds': elapsed, 'publicationHash': result['receipt']['publicationHash']}), flush=True)
        print(str(len(checks)) + ' PostgreSQL/CLI checks passed.', flush=True)
    finally:
        for name in databases:
            subprocess.run([*DOCKER, 'exec', container, 'dropdb', '-U', 'postgres', '--force', name], check=True, capture_output=True)


if __name__ == '__main__':
    main()
