#!/usr/bin/env python3
"""Test internal observation storage in an existing networkless PostgreSQL container."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
from pathlib import Path
import subprocess
import uuid

DOCKER = ['/usr/bin/docker', '--host', 'unix:///var/run/docker.sock']
ROOT = Path(__file__).resolve().parent.parent
MIGRATION = ROOT / 'supabase/migrations/20261011235649_entity_discovery_internal_staging.sql'
SCAN_MIGRATION = ROOT / 'supabase/migrations/20261012124548_entity_discovery_scan_progress.sql'


def quote(value):
    return "'" + value.replace("'", "''") + "'"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--container', required=True)
    parser.add_argument('--package', type=Path)
    args = parser.parse_args()
    network = subprocess.check_output([*DOCKER, 'inspect', '--format', '{{.HostConfig.NetworkMode}}', args.container], text=True).strip()
    if network != 'none':
        raise RuntimeError('NETWORKLESS_DATABASE_REQUIRED')
    database = 'entity_discovery_' + uuid.uuid4().hex
    subprocess.run([*DOCKER, 'exec', args.container, 'createdb', '-U', 'postgres', database], check=True)
    checks = []

    def sql(body, failure=None):
        result = subprocess.run([*DOCKER, 'exec', '-i', args.container, 'psql', '-X', '-At', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', database],
                                input=body, text=True, capture_output=True)
        if failure:
            if result.returncode == 0 or failure not in result.stderr:
                raise AssertionError(f'Expected {failure}: {result.stderr}')
        elif result.returncode:
            raise AssertionError(result.stderr)
        return result.stdout.strip()

    def stage(rows):
        return "set role service_role; select public.stage_entity_discovery_observations(" + quote(json.dumps(rows, ensure_ascii=False)) + '::jsonb);'

    def check(label, condition):
        if not condition:
            raise AssertionError(label)
        checks.append(label)

    try:
        sql("""do $$ begin
          if not exists(select 1 from pg_roles where rolname='anon') then create role anon; end if;
          if not exists(select 1 from pg_roles where rolname='authenticated') then create role authenticated; end if;
          if not exists(select 1 from pg_roles where rolname='service_role') then create role service_role bypassrls; end if;
        end $$;
        create table public.entities(id integer primary key, name text not null);
        insert into public.entities values(1, 'Existing Identity');
        """)
        sql(MIGRATION.read_text())
        sql(SCAN_MIGRATION.read_text())
        advance = "set role service_role; select public.advance_entity_discovery_scan('articles',0,'00000000-0000-0000-0000-000000000001');"
        with ThreadPoolExecutor(max_workers=2) as pool:
            advances = list(pool.map(lambda _: sql(advance).splitlines()[-1], range(2)))
        check('only one concurrent scanner advances a revision', sorted(advances) == ['f', 't'])
        check('stale scanner cannot rewind progress', sql("set role service_role; select public.advance_entity_discovery_scan('articles',0,null);").splitlines()[-1] == 'f')
        check('completed sweep resets its cursor', sql("set role service_role; select public.advance_entity_discovery_scan('articles',1,null);").splitlines()[-1] == 't')
        check('sweep count and revision reconciled', sql("select revision || ':' || completed_sweeps || ':' || (after_id is null) from public.entity_discovery_scan_progress;") == '2:1:true')
        for role in ['anon', 'authenticated']:
            sql(f'set role {role}; select * from public.entity_discovery_scan_progress;', 'permission denied')
            sql(f"set role {role}; select public.advance_entity_discovery_scan('articles',2,null);", 'permission denied')
            checks.append(role + ' denied scan state and function')
        text = '😀 Lindiwe Mokoena spoke.'
        row = {'id': 'a'*64, 'sourceIdentity': 'fixture', 'sourceRecordId': 'row-1', 'sourceUrl': 'https://example.org/report', 'sourceClass': 'document',
               'sourceSha256': 'b'*64, 'contentSha256': hashlib.sha256(text.encode()).hexdigest(), 'text': text,
               'name': 'Lindiwe Mokoena', 'normalizedName': 'lindiwe mokoena', 'start': 2, 'end': 17,
               'pageStart': 1, 'pageEnd': 1, 'publishedAt': None, 'extractionVersion': 'fixture-v1',
               'version': 'entity-discovery-v1', 'state': 'unresolved', 'clientVisible': False}
        first = json.loads(sql(stage([row])).splitlines()[-1])
        check('first insert', first == {'inserted': 1, 'unchanged': 0})
        second = json.loads(sql(stage([row])).splitlines()[-1])
        check('exact replay', second == {'inserted': 0, 'unchanged': 1})
        check('unicode evidence roundtrip', json.loads(sql("select payload from public.entity_discovery_observations where id='"+'a'*64+"';")) == row)
        for role in ['anon', 'authenticated']:
            sql(f'set role {role}; select * from public.entity_discovery_observations;', 'permission denied')
            sql(f"set role {role}; select public.stage_entity_discovery_observations('[]');", 'permission denied')
            checks.append(role + ' denied table and function')
        sql("set role service_role; update public.entity_discovery_observations set normalized_name='changed';", 'permission denied')
        checks.append('observations are append only for service role')
        sql(stage([{**row, 'clientVisible': True}]), 'INVALID_DISCOVERY_OBSERVATION')
        sql(stage([{**row, 'state': 'verified'}]), 'INVALID_DISCOVERY_OBSERVATION')
        sql(stage([{**row, 'text': 'different'}]), 'DISCOVERY_EVIDENCE_MISMATCH')
        sql(stage([{**row, 'sourceIdentity': 'changed-source'}]), 'DISCOVERY_REPLAY_CONFLICT')
        checks.append('visibility, evidence and replay changes refused')
        sql(stage([{**row, 'id': 'c'*64}, {**row, 'id': 'd'*64, 'end': 16}]), 'DISCOVERY_EVIDENCE_MISMATCH')
        check('failed batch rolled back', sql('select count(*) from public.entity_discovery_observations;') == '1')
        concurrent = {**row, 'id': 'e'*64}
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(lambda _: json.loads(sql(stage([concurrent])).splitlines()[-1]), range(2)))
        check('concurrent replay inserts once', sum(r['inserted'] for r in results) == 1 and sum(r['unchanged'] for r in results) == 1)
        imported = 0
        if args.package:
            manifest = json.loads((args.package / 'manifest.json').read_text())
            raw = (args.package / 'observations.jsonl').read_bytes()
            check('real package binding', hashlib.sha256(raw).hexdigest() == manifest['observationsSha256'])
            rows = [json.loads(line) for line in raw.splitlines() if line]
            for start in range(0, len(rows), 100):
                batch = rows[start:start+100]
                first = json.loads(sql(stage(batch)).splitlines()[-1])
                second = json.loads(sql(stage(batch)).splitlines()[-1])
                check(f'real batch {start} insert and replay', first['inserted'] == len(batch) and second['unchanged'] == len(batch))
                imported += first['inserted']
            stored = {item['id']: item for item in [json.loads(line) for line in sql('select payload from public.entity_discovery_observations;').splitlines()]}
            check('every real observation read back unchanged', all(stored[row['id']] == row for row in rows))
        check('canonical entities unchanged', sql('select count(*) from public.entities;') == '1' and sql('select name from public.entities;') == 'Existing Identity')
        check('RLS enabled', sql("select relrowsecurity from pg_class where oid='public.entity_discovery_observations'::regclass;") == 't')
        print(json.dumps({'checks_passed': len(checks), 'checks': checks, 'real_observations_verified': imported, 'production_writes': 0}))
    finally:
        subprocess.run([*DOCKER, 'exec', args.container, 'dropdb', '-U', 'postgres', database], check=True)


if __name__ == '__main__':
    main()
