#!/usr/bin/env python3
"""Validate appointment claim storage in a disposable, networkless PostgreSQL container."""
import json
from pathlib import Path
import subprocess
import time
import uuid
from concurrent.futures import ThreadPoolExecutor

ROOT = Path(__file__).resolve().parent.parent
DOCKER = ['/usr/bin/docker', '--host', 'unix:///var/run/docker.sock']

def literal(value):
    return "'" + value.replace("'", "''") + "'"

def stable(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':'))

def main():
    container = 'openpulse-appointment-test-' + uuid.uuid4().hex[:10]
    subprocess.run([*DOCKER, 'run', '--pull=never', '-d', '--name', container, '--network', 'none', '--tmpfs', '/var/lib/postgresql/data',
                    '-e', 'POSTGRES_HOST_AUTH_METHOD=trust', 'postgres:17-alpine'], check=True, capture_output=True)
    checks = []
    def sql(statement, error=None):
        result = subprocess.run([*DOCKER, 'exec', '-i', container, 'psql', '-X', '-U', 'postgres', '-qAt', '-v', 'ON_ERROR_STOP=1'],
                                input=statement, text=True, capture_output=True, timeout=60)
        if error:
            assert result.returncode and error in result.stderr, result.stderr
        elif result.returncode:
            raise RuntimeError(result.stderr)
        return result.stdout.strip()
    def check(name, ok=True):
        assert ok, name
        checks.append(name)
        print('PASS ' + name, flush=True)
    try:
        for _ in range(60):
            if subprocess.run([*DOCKER, 'exec', container, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres'], capture_output=True).returncode == 0:
                break
            time.sleep(.5)
        initial = (ROOT / 'supabase/migrations/20260306150813_initial_schema.sql').read_text()
        sql('create role anon; create role authenticated; create role service_role bypassrls;'
            + initial[initial.index('CREATE TYPE entity_type'):initial.index('CREATE TYPE content_source')]
            + initial[initial.index('CREATE TABLE entities ('):initial.index('CREATE INDEX idx_entities_type')]
            + '''alter table entities enable row level security;
            create table articles(id uuid primary key,title text,content text,url text,published_at timestamptz,platform text);
            create table knowledge_chunks(id uuid primary key,content text,source_url text,published_at timestamptz,page_start integer,page_end integer);
            create table pmg_content(id uuid primary key,title text,body text,source_url text,published_at timestamptz);
            grant select,insert,update on entities to service_role;
            grant select on articles,knowledge_chunks,pmg_content to service_role;''')
        for name in ['20261011235649_entity_discovery_internal_staging.sql', '20261012053121_entity_register_evidence.sql',
                     '20261013120000_entity_connections.sql', '20261013150000_entity_publication.sql', '20261014000605_entity_appointment_claims.sql']:
            sql((ROOT / 'supabase/migrations' / name).read_text())
        code = """const {appointmentHarness}=require('./__tests__/fixtures/entity-appointment-proof/harness.ts');
        const {publicationFixture}=require('./__tests__/fixtures/entity-publication-publisher/cases.ts');
        const h=appointmentHarness(); const f=publicationFixture({raw:h.proof.sources.members.raw,retrievedAt:h.proof.sources.members.retrievedAt});
        console.log(JSON.stringify({request:f.request,names:f.names,proof:h.proof}));"""
        f = json.loads(subprocess.check_output(['node', '--import', 'tsx', '-e', code], cwd=ROOT, text=True))
        sql('set role service_role;select store_entity_register(' + literal(stable(f['request']['collection'])) + '::jsonb,' + literal(stable(f['names'])) + '::jsonb);')
        sql('set role service_role;select publish_entity_publication(' + literal(stable(f['request'])) + '::jsonb);')
        entity = sql('select entity_id from entity_authority_bindings where identity_key=' + literal(f['proof']['identityKey']) + ';')
        def publish(proof=f['proof'], error=None):
            output = sql('set role service_role;select store_entity_appointment_claim(' + literal(entity) + '::uuid,' + literal(stable(proof)) + '::jsonb);', error)
            return json.loads(output) if not error else None
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(lambda _: publish(), range(2)))
        check('real-source package stores once under concurrent replay', sorted(r['replayed'] for r in results) == [False, True])
        check('stored paragraph and day precision retained', json.loads(sql('select body from entity_appointment_claims;')) == f['proof'])
        for role in ['anon', 'authenticated']:
            sql('set role ' + role + ';select * from entity_appointment_claims;', 'permission denied')
            sql('set role ' + role + ';select store_entity_appointment_claim(' + literal(entity) + ',\'{}\');', 'permission denied')
            check(role + ' cannot read or publish')
        altered = json.loads(stable(f['proof'])); altered['appointment']['effectiveDate'] = '2024-06-30'
        publish(altered, 'INVALID_APPOINTMENT_CLAIM')
        check('altered package rejected atomically', sql('select count(*) from entity_appointment_claims;') == '1')
        sql("update entity_register_heads set revoked=true;")
        publish(error='CANONICAL_AUTHORITY_PROOF_REQUIRED')
        check('revoked register blocks publication and replay')
        sql("update entity_register_heads set revoked=false;")
        sql("set role service_role;update entity_appointment_claims set body='{}';", 'permission denied')
        sql("update entity_appointment_claims set body='{}';", 'IMMUTABLE_APPOINTMENT_CLAIM')
        sql('delete from entity_appointment_claims;', 'IMMUTABLE_APPOINTMENT_CLAIM')
        check('immutable source body protected even from owner mutation')
        sql('set role service_role;update entity_appointment_claims set revoked=true;')
        publish(error='APPOINTMENT_REPLAY_CONFLICT')
        sql('set role service_role;update entity_appointment_claims set revoked=false;', 'IMMUTABLE_APPOINTMENT_CLAIM')
        check('revocation is permanent and replay cannot resurrect claim')
        print(str(len(checks)) + ' PostgreSQL appointment checks passed.', flush=True)
    finally:
        subprocess.run([*DOCKER, 'rm', '-f', container], check=True, capture_output=True)

if __name__ == '__main__':
    main()
