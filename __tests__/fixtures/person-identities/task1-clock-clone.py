"""Create one fresh unmigrated timing clone; no migration/capture operation exists."""
from pathlib import Path
import datetime
import hashlib
import json
import subprocess
import sys
import time

ROOT = Path('/home/lunga/openpulse')
EVIDENCE = Path('/home/lunga/openpulse-evidence/phase37-task1-clock-review-20261019')
FROZEN = Path('/home/lunga/openpulse-evidence/phase37-task1-regenerated-baseline-20261018')
CONTAINER = 'openpulse-entity-task1-clocktiming-20261019'
DATABASE = 'task1_clocktiming_20261019'
DOCKER = ['/usr/bin/docker', '--host', 'unix:///var/run/docker.sock']
DUMP_SHA = '64a7139ef414023459aa5d5da4a12c7698207d98665508ea20330219372cc0b1'
MIGRATION_SHA = 'fd8091305ab47701967590b5f17ada49216a80c64109d6894ad87baf0b50cb09'


def run(args, data=None, probe=False, timeout=120):
    started = datetime.datetime.now(datetime.timezone.utc).isoformat()
    result = subprocess.run(args, input=data, capture_output=True, timeout=timeout)
    record = {'command': args, 'startedAt': started,
              'completedAt': datetime.datetime.now(datetime.timezone.utc).isoformat(),
              'stdinSha256': hashlib.sha256(data).hexdigest() if data is not None else None,
              'exitCode': result.returncode, 'startupProbe': probe,
              'stdout': result.stdout.decode(errors='replace'),
              'stderr': result.stderr.decode(errors='replace')}
    ledger = EVIDENCE / 'clone-command-ledger.json'
    records = json.loads(ledger.read_text()) if ledger.exists() else []
    records.append(record)
    ledger.write_text(json.dumps(records, indent=2) + '\n')
    if result.returncode and not probe:
        raise RuntimeError('STOP_ON_FIRST_FAILURE:' + json.dumps(record))
    return result


def psql(sql, probe=False):
    return run(DOCKER + ['exec', '-i', CONTAINER, 'psql', '-X', '-qAt', '-U',
                        'postgres', '-d', DATABASE, '-v', 'ON_ERROR_STOP=1',
                        '-v', 'VERBOSITY=verbose'], sql.encode(), probe=probe)


def create():
    migration = ROOT / 'supabase/migrations/20261017010000_general_person_identity_evidence.sql'
    actual_hash = run(['/usr/bin/sha256sum', str(migration)]).stdout.decode().split()[0]
    if actual_hash != MIGRATION_SHA:
        raise RuntimeError('APPROVAL_VOID_NEW_SHA256:' + actual_hash)
    dump = (FROZEN / 'regenerated-baseline.dump').read_bytes()
    if hashlib.sha256(dump).hexdigest() != DUMP_SHA:
        raise RuntimeError('FROZEN_DUMP_HASH_MISMATCH')
    run(DOCKER + ['image', 'inspect', 'pgvector/pgvector:pg17', '--format', '{{.Id}}'])
    names = run(DOCKER + ['ps', '-a', '--format', '{{.Names}}']).stdout.decode().splitlines()
    if CONTAINER in names:
        raise RuntimeError('EXCLUSIVE_NEW_CLONE_ALREADY_EXISTS')
    identifier = run(DOCKER + ['run', '--pull=never', '--detach', '--name', CONTAINER,
        '--network=none', '--label', 'openpulse.phase37-task1=true',
        '--label', 'openpulse.phase37-clone-gate=clock-review-unmigrated',
        '--tmpfs', '/var/lib/postgresql/data:rw', '-e', 'POSTGRES_DB=' + DATABASE,
        '-e', 'POSTGRES_HOST_AUTH_METHOD=trust', 'pgvector/pgvector:pg17', 'postgres',
        '-c', 'track_functions=all', '-c', 'log_min_messages=log',
        '-c', 'log_timezone=UTC', '-c', 'log_line_prefix=%m|%p|%a|',
        '-c', 'log_duration=off', '-c', 'log_statement=none']).stdout.decode().strip()
    deadline = time.monotonic() + 60
    while time.monotonic() < deadline:
        state = json.loads(run(DOCKER + ['inspect', CONTAINER]).stdout)[0]
        if not state['State']['Running']:
            raise RuntimeError('CLONE_EXITED_DURING_STARTUP')
        process = run(DOCKER + ['exec', CONTAINER, 'cat', '/proc/1/comm'])
        if process.stdout.decode().strip() == 'postgres':
            ready = psql('BEGIN READ ONLY;SELECT current_database();ROLLBACK;', probe=True)
            if ready.returncode == 0 and ready.stdout.decode().strip() == DATABASE:
                break
        time.sleep(0.5)
    else:
        raise RuntimeError('FINAL_POSTGRES_PID1_AND_QUERY_READINESS_FAILED')
    info = json.loads(run(DOCKER + ['inspect', CONTAINER]).stdout)[0]
    host = info['HostConfig']
    if (host['NetworkMode'] != 'none' or host.get('Binds') or host.get('PortBindings')
            or info['Mounts'] or '/var/lib/postgresql/data' not in host['Tmpfs']):
        raise RuntimeError('CLONE_ISOLATION_FAILED')
    psql('DO $$ BEGIN CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; '
         'CREATE ROLE service_role NOLOGIN BYPASSRLS; END $$;')
    run(DOCKER + ['exec', '-i', CONTAINER, 'pg_restore', '--exit-on-error',
                 '--single-transaction', '--no-owner', '--no-comments', '-U',
                 'postgres', '-d', DATABASE], dump)
    receipt = json.loads((FROZEN / 'baseline-freeze-receipt.json').read_text())
    query = receipt['recordsQuery']
    # Restore verification also uses a read-only transaction on this clone.
    actual = json.loads(psql('BEGIN READ ONLY;' + query + ';ROLLBACK;').stdout)
    expected = json.loads((FROZEN / 'persisted-baseline-records.json').read_text())
    expected = expected.get('result', expected)
    if actual != expected:
        raise RuntimeError('RESTORED_BASELINE_RECORDS_MISMATCH')
    catalog = psql("BEGIN READ ONLY;SELECT jsonb_build_object('personSurfaceTable',"
                   "to_regclass('public.entity_person_name_surfaces')::text,'personPublisher',"
                   "to_regprocedure('public.publish_person_identities(jsonb)')::text);ROLLBACK;")
    unmigrated = json.loads(catalog.stdout)
    if unmigrated != {'personSurfaceTable': None, 'personPublisher': None}:
        raise RuntimeError('TIMING_CLONE_MUST_BE_UNMIGRATED')
    result = {'status': 'PASS', 'container': CONTAINER, 'database': DATABASE,
              'containerId': identifier, 'dumpSha256': DUMP_SHA,
              'restoredRecordsMatch': True, 'migrationApplied': False,
              'catalog': unmigrated, 'isolation': info}
    (EVIDENCE / 'timing-clone-creation.json').write_text(json.dumps(result, indent=2) + '\n')
    print(json.dumps({k: v for k, v in result.items() if k != 'isolation'}, indent=2))


def stop():
    run(DOCKER + ['stop', '--time', '10', CONTAINER])
    state = json.loads(run(DOCKER + ['inspect', CONTAINER]).stdout)[0]['State']
    if state['Running'] or state['ExitCode'] != 0:
        raise RuntimeError('TIMING_CLONE_SHUTDOWN_FAILED')
    (EVIDENCE / 'timing-clone-shutdown.json').write_text(json.dumps(state, indent=2) + '\n')
    print(json.dumps({'Running': state['Running'], 'ExitCode': state['ExitCode']}))


if __name__ == '__main__':
    operation = sys.argv[1] if len(sys.argv) == 2 else ''
    if operation not in ['create', 'stop']:
        raise RuntimeError('ONLY_UNMIGRATED_TIMING_CREATE_OR_STOP_ALLOWED')
    {'create': create, 'stop': stop}[operation]()
