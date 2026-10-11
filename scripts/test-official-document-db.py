#!/usr/bin/env python3
"""Test official collection guards in a disposable networkless PostgreSQL fixture."""
import json
from pathlib import Path
import subprocess
import time
import uuid

ROOT = Path(__file__).resolve().parent.parent


def main():
    container = 'openpulse-official-fixture-' + uuid.uuid4().hex[:12]
    subprocess.run(['docker', 'run', '-d', '--network', 'none', '--name', container,
                    '-e', 'POSTGRES_PASSWORD=fixture-only', 'pgvector/pgvector:pg17'], check=True, capture_output=True)
    checks = []

    def sql(body, failure=None):
        result = subprocess.run(['docker', 'exec', '-i', container, 'psql', '-X', '-At', '-v',
                                 'ON_ERROR_STOP=1', '-U', 'postgres'], input=body, text=True, capture_output=True)
        if failure:
            assert result.returncode != 0 and failure in result.stderr, result.stderr
        else:
            assert result.returncode == 0, result.stderr
        return result.stdout.strip()

    def check(name, value):
        assert value, name
        checks.append(name)

    try:
        for _ in range(100):
            ready = subprocess.run(['docker', 'exec', container, 'sh', '-c',
                                    'test "$(head -n 1 /var/lib/postgresql/data/postmaster.pid)" = 1 && pg_isready -U postgres'], capture_output=True)
            if ready.returncode == 0:
                break
            time.sleep(0.1)
        else:
            raise RuntimeError('FIXTURE_NOT_READY')
        sql("""create role anon; create role authenticated; create role service_role bypassrls;
          alter default privileges in schema public grant all on tables to anon,authenticated,service_role;
          create schema storage;
          create table storage.buckets(id text primary key,name text,public boolean,file_size_limit bigint,allowed_mime_types text[]);""")
        migration = next((ROOT/'supabase/migrations').glob('*_official_document_collection.sql'))
        sql(migration.read_text())
        record = {'source_key':'govza-notices','native_id':'test-notice','metadata':{'title':'Original','publication_date':'2026-10-09'},'metadata_sha256':'a'*64}

        def observe(value):
            encoded = json.dumps(value).replace("'", "''")
            return "select public.observe_official_documents('" + encoded + "'::jsonb);"

        sql('set role service_role;' + observe([record]))
        check('observed exactly once', sql('select count(*) from public.official_document_sources;') == '1')
        sql("update public.official_document_sources set next_check_at=now()+interval '7 days';")
        sql('set role service_role;' + observe([record]))
        check('duplicate discovery preserves check cadence', sql("select next_check_at > now()+interval '6 days' from public.official_document_sources;") == 't')
        original_seen = sql('select first_seen_at from public.official_document_sources;')
        record['metadata_sha256'] = 'b'*64
        record['metadata']['title'] = 'Updated title'
        sql('set role service_role;' + observe([record]))
        check('changed publisher metadata becomes due immediately', sql('select next_check_at <= now() from public.official_document_sources;') == 't')
        check('first discovery timestamp retained', sql('select first_seen_at from public.official_document_sources;') == original_seen)
        sql(observe([]), 'OFFICIAL_OBSERVATIONS_INVALID'); checks.append('empty observations refused')
        sql(observe([record]*101), 'OFFICIAL_OBSERVATIONS_INVALID'); checks.append('observation batch bounded')
        sql("""set role service_role; insert into public.official_document_versions(source_key,native_id,raw_sha256,
          metadata_sha256,download_reference,metadata,storage_bucket,storage_path,size_bytes,pages,page_count,
          text_sha256,extraction_status,parser_version) values('govza-notices','test-notice',repeat('c',64),
          repeat('b',64),'https://www.gov.za/original.pdf','{}','official-source-archive','sha256/'||repeat('c',64)||'.pdf',
          100,'[{"physical_page":1,"text":"Full page"}]',1,repeat('d',64),'ready_for_review','fixture');""")
        sql("set role service_role; update public.official_document_versions set pages='[]';", 'permission denied'); checks.append('service cannot overwrite an archived receipt')
        sql('set role service_role; delete from public.official_document_versions;', 'permission denied'); checks.append('service cannot delete an archived receipt')
        sql("update public.official_document_versions set page_count=null;", 'check constraint'); checks.append('a completed extraction cannot omit its page count')
        sql("update public.official_document_versions set page_count=2;", 'check constraint'); checks.append('a partial page array cannot claim full coverage')
        recovery = next((ROOT/'supabase/migrations').glob('*_official_document_runtime_recovery.sql'))
        sql(recovery.read_text())
        sql("""set role service_role; insert into public.official_document_versions
          select source_key,native_id,raw_sha256,metadata_sha256,download_reference,metadata,storage_bucket,storage_path,
          size_bytes,pages,page_count,text_sha256,extraction_status,'recovered-parser',collected_at
          from public.official_document_versions;""")
        check('new parser receipt coexists with the immutable earlier version', sql('select count(*) from public.official_document_versions;') == '2')
        for role in ['anon','authenticated']:
            sql('set role '+role+';select * from public.official_document_versions;', 'permission denied'); checks.append(role+' cannot read private documents')
            sql('set role '+role+';'+observe([record]), 'permission denied'); checks.append(role+' cannot observe or mutate sources')
        check('both new tables have RLS', sql("select count(*) from pg_class where relname in ('official_document_sources','official_document_versions') and relrowsecurity;") == '2')
        check('source observer is invoker with empty path', sql("select not prosecdef and 'search_path=\"\"'=any(proconfig) from pg_proc where proname='observe_official_documents';") == 't')
        check('original archive is private and byte bounded', sql("select not public and file_size_limit=20971520 and allowed_mime_types=ARRAY['application/pdf'] from storage.buckets;") == 't')
        print(json.dumps({'status':'passed','checks':len(checks),'names':checks,'migration':migration.name,'network':'none'}))
    finally:
        subprocess.run(['docker','rm','-f',container],check=True,capture_output=True)


if __name__ == '__main__':
    main()
