"""Run one separately authorised pre-A probe on one fresh unmigrated local clone."""
from pathlib import Path
import argparse
import datetime
import hashlib
import json
import os
import re
import subprocess
import time


ROOT = Path('/home/lunga/openpulse')
FIXTURES = ROOT / '__tests__/fixtures/person-identities'
EVIDENCE = Path('/home/lunga/openpulse-evidence-private/main-reconcile-20261108/tree/__tests__/fixtures/person-identities/stall-probe-approved-20261020')
FROZEN = Path('/home/lunga/openpulse-evidence/phase37-task1-regenerated-baseline-20261018')
CONTAINER = 'openpulse-entity-task1-stall-head-approved-20261020'
DATABASE = 'task1_stall_head_approved_20261020'
DOCKER = ['/usr/bin/docker', '--host', 'unix:///var/run/docker.sock']
NODE = '/home/lunga/.nvm/versions/node/v20.19.5/bin/node'
IMAGE = 'sha256:1bea307dfb3ee30541a7acf7de14b58bcd6948da98e5d31a04c627c4d35ec64b'
HEAD_SHA = 'ba7ace63296bf3b9a5f600ac443a876e335c59ad'
DUMP_SHA = '64a7139ef414023459aa5d5da4a12c7698207d98665508ea20330219372cc0b1'
RECORDS_SHA = '68b8cd5a06d5372a520d0451d2168e14c6cac57fa31e31aa54314f37dbe44609'
MIGRATION_SHA = 'fd8091305ab47701967590b5f17ada49216a80c64109d6894ad87baf0b50cb09'
DEADLINE = datetime.datetime.fromisoformat('2026-10-23T14:06:03.577+00:00')
CLOCK_SQL = """BEGIN READ ONLY; SELECT jsonb_build_object('database',current_database(),
 'sqlNow',now(),'statementTimestamp',statement_timestamp(),'sqlClockTimestamp',clock_timestamp(),
 'logTimezone',current_setting('log_timezone'),'timezone',current_setting('TimeZone'),
 'logLinePrefix',current_setting('log_line_prefix')); ROLLBACK;"""
CATALOG_SQL = """BEGIN READ ONLY; SELECT jsonb_build_object(
 'personSurfaceTable',to_regclass('public.entity_person_name_surfaces')::text,
 'personPublisher',to_regprocedure('public.publish_person_identities(jsonb)')::text,
 'headSnapshotRpc',to_regprocedure('public.load_entity_query_context_v2(text[],text[],text[],text[])')::text);
 ROLLBACK;"""


def utc_now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat()


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def write_new(name, value):
    EVIDENCE.mkdir(parents=True, exist_ok=True)
    with (EVIDENCE / name).open('x', encoding='utf-8') as handle:
        handle.write(json.dumps(value, indent=2) + '\n')


class Commands:
    def __init__(self):
        self.sequence = 0
        self.path = EVIDENCE / 'clone-commands.jsonl'
        require(not self.path.exists(), 'SINGLE_PROBE_COMMAND_LEDGER_ALREADY_EXISTS')

    def append(self, record):
        with self.path.open('a', encoding='utf-8') as handle:
            handle.write(json.dumps(record) + '\n')
            handle.flush()
            os.fsync(handle.fileno())

    def run(self, command, data=None, timeout=120, env=None):
        self.sequence += 1
        record = {'commandIndex': self.sequence, 'command': command, 'startedAtUtc': utc_now(),
                  'stdinSha256': hashlib.sha256(data).hexdigest() if data is not None else None}
        if data is not None and 'psql' in command:
            record['stdinSql'] = data.decode()
        self.append(dict(record, event='STARTED'))
        try:
            result = subprocess.run(command, input=data, capture_output=True, timeout=timeout, env=env, check=False)
        except (OSError, subprocess.TimeoutExpired) as error:
            self.append(dict(record, event='FAILED', completedAtUtc=utc_now(), exitCode=None, error=str(error)))
            raise
        record.update(event='FINISHED', completedAtUtc=utc_now(), exitCode=result.returncode,
                      stdout=result.stdout.decode(errors='replace'), stderr=result.stderr.decode(errors='replace'))
        self.append(record)
        require(result.returncode == 0, 'STOP_ON_FIRST_COMMAND_FAILURE:' + str(self.sequence))
        return result, record


def psql(commands, sql, read_only=True):
    options = 'PGOPTIONS=-c log_statement=all -c log_min_duration_statement=0'
    if read_only:
        options += ' -c default_transaction_read_only=on'
    return commands.run(DOCKER + ['exec', '-i', '-e', options, CONTAINER, 'psql', '-X', '-qAt',
                        '-U', 'postgres', '-d', DATABASE, '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=verbose'], sql.encode())


def inspect_clone(commands, identifier):
    result, _ = commands.run(DOCKER + ['inspect', CONTAINER])
    info = json.loads(result.stdout)[0]
    host = info['HostConfig']
    require(info['Id'] == identifier and info['State']['Running'] is True
            and info['Config']['Labels'].get('openpulse.phase37-stall-probe') == '20261020'
            and host['NetworkMode'] == 'none' and not host.get('Binds') and not host.get('PortBindings')
            and not info['Mounts'] and '/var/lib/postgresql/data' in host['Tmpfs'],
            'EXCLUSIVE_NETWORKLESS_TMPFS_PROBE_CLONE_REQUIRED')
    return {'containerId': identifier, 'network': 'none', 'noPorts': True, 'noBinds': True,
            'noMounts': True, 'tmpfs': '/var/lib/postgresql/data'}


def clocks(commands):
    host_start = utc_now()
    date, date_command = commands.run(DOCKER + ['exec', CONTAINER, 'date', '-u', '+%Y-%m-%dT%H:%M:%SZ'])
    container_utc = date.stdout.decode().strip()
    require(re.fullmatch(r'\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z', container_utc) is not None,
            'CONTAINER_CLOCK_INVALID')
    datetime.datetime.fromisoformat(container_utc.replace('Z', '+00:00'))
    sql, sql_command = psql(commands, CLOCK_SQL)
    result = json.loads(sql.stdout)
    require(result['database'] == DATABASE and result['logTimezone'] == 'UTC'
            and result['timezone'] == 'UTC' and result['logLinePrefix'] == '%m|%p|%a|',
            'PROBE_CLOCK_OR_LOG_SETTINGS_MISMATCH')
    return {'hostStartedAtUtc': host_start, 'hostCompletedAtUtc': utc_now(),
            'containerUtc': container_utc, 'containerClockPrecision': 'one-second resolution', 'sql': result,
            'containerCommandIndex': date_command['commandIndex'], 'sqlCommandIndex': sql_command['commandIndex']}


def verified(commands, path, expected):
    actual, _ = commands.run(['/usr/bin/sha256sum', str(path)])
    data = path.read_bytes()
    require(actual.stdout.decode().split()[0] == expected and hashlib.sha256(data).hexdigest() == expected,
            'PROTECTED_FILE_HASH_MISMATCH:' + str(path))
    return data


def create(commands):
    require(not (EVIDENCE / 'clone-intent.json').exists(), 'SECOND_PROBE_REQUIRES_NEW_FOUNDER_APPROVAL')
    require(not (EVIDENCE / 'probe-start.json').exists(), 'SECOND_PROBE_REQUIRES_NEW_FOUNDER_APPROVAL')
    require('PERSON_TASK1_COHORT_GATE' not in os.environ and 'PERSON_TASK1_CLOCK_DIFF_APPROVAL' not in os.environ,
            'FULL_CAPTURE_FLAGS_MUST_REMAIN_ABSENT')
    remaining = (DEADLINE - datetime.datetime.now(datetime.timezone.utc)).total_seconds()
    require(remaining > 25_200, 'FROZEN_DEADLINE_RESERVATION_NO_GO')
    head, _ = commands.run(['/usr/bin/git', '-C', str(ROOT), 'rev-parse', 'HEAD'])
    require(head.stdout.decode().strip() == HEAD_SHA, 'PINNED_HEAD_CHANGED')
    verified(commands, ROOT / 'supabase/migrations/20261017010000_general_person_identity_evidence.sql', MIGRATION_SHA)
    dump = verified(commands, FROZEN / 'regenerated-baseline.dump', DUMP_SHA)
    expected = json.loads(verified(commands, FROZEN / 'persisted-baseline-records.json', RECORDS_SHA))
    image, _ = commands.run(DOCKER + ['image', 'inspect', IMAGE, '--format', '{{.Id}}'])
    require(image.stdout.decode().strip() == IMAGE, 'FROZEN_IMAGE_NOT_AVAILABLE_WITHOUT_PULL')
    names, _ = commands.run(DOCKER + ['ps', '-a', '--filter', 'name=' + CONTAINER, '--format', '{{.Names}}'])
    require(CONTAINER not in names.stdout.decode().splitlines(), 'FRESH_EXCLUSIVE_PROBE_TARGET_ALREADY_EXISTS')
    write_new('clone-intent.json', {'container': CONTAINER, 'database': DATABASE, 'createdAtUtc': utc_now(),
              'head': HEAD_SHA, 'maximumRpcCalls': 50, 'fullCaptureAuthorised': False, 'migrationApplied': False})
    result, run_command = commands.run(DOCKER + ['run', '--pull=never', '--detach', '--name', CONTAINER,
        '--network=none', '--label', 'openpulse.phase37-task1=true', '--label', 'openpulse.phase37-stall-probe=20261020',
        '--tmpfs', '/var/lib/postgresql/data:rw', '-e', 'POSTGRES_DB=' + DATABASE,
        '-e', 'POSTGRES_HOST_AUTH_METHOD=trust', IMAGE, 'postgres', '-c', 'listen_addresses=',
        '-c', 'track_functions=all', '-c', 'log_min_messages=log', '-c', 'log_timezone=UTC',
        '-c', 'logging_collector=off', '-c', 'log_destination=stderr', '-c', 'timezone=UTC',
        '-c', 'log_line_prefix=%m|%p|%a|', '-c', 'log_duration=off', '-c', 'log_statement=none'])
    identifier = result.stdout.decode().strip()
    require(re.fullmatch(r'[a-f0-9]{64}', identifier) is not None, 'FULL_CONTAINER_ID_REQUIRED')
    write_new('clone-identity.json', {'container': CONTAINER, 'containerId': identifier})
    startup_deadline = time.monotonic() + 60
    while time.monotonic() < startup_deadline:
        process, _ = commands.run(DOCKER + ['exec', CONTAINER, 'cat', '/proc/1/comm'])
        if process.stdout.decode().strip() == 'postgres':
            break
        time.sleep(0.25)
    else:
        raise RuntimeError('FINAL_POSTGRES_STARTUP_DEADLINE_EXCEEDED')
    isolation = inspect_clone(commands, identifier)
    start_clocks = clocks(commands)
    psql(commands, 'DO $$ BEGIN CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; '
         'CREATE ROLE service_role NOLOGIN BYPASSRLS; END $$;', read_only=False)
    _, restore_command = commands.run(DOCKER + ['exec', '-i', CONTAINER, 'pg_restore', '--exit-on-error',
        '--single-transaction', '--no-owner', '--no-comments', '-U', 'postgres', '-d', DATABASE], dump)
    freeze = json.loads((FROZEN / 'baseline-freeze-receipt.json').read_text())
    records, records_command = psql(commands, freeze['recordsQuery'])
    require(json.loads(records.stdout) == expected.get('result', expected), 'RESTORED_FROZEN_RECORDS_MISMATCH')
    catalog, _ = psql(commands, CATALOG_SQL)
    actual_catalog = json.loads(catalog.stdout)
    require(actual_catalog['personSurfaceTable'] is None and actual_catalog['personPublisher'] is None
            and actual_catalog['headSnapshotRpc'] == 'load_entity_query_context_v2(text[],text[],text[],text[])',
            'UNMIGRATED_HEAD_CATALOG_REQUIRED')
    end_clocks = clocks(commands)
    receipt = {'version': 'task1-pre-a-stall-clone-v1', 'status': 'PASS', 'container': CONTAINER,
        'database': DATABASE, 'containerId': identifier, 'head': HEAD_SHA, 'dumpSha256': DUMP_SHA,
        'migrationSha256': MIGRATION_SHA, 'migrationApplied': False, 'recordsMatch': True,
        'catalog': actual_catalog, 'isolation': isolation, 'sourceFreezeCapturedAtUtc': freeze['capturedAt'],
        'createdAtUtc': run_command['completedAtUtc'], 'restoredAtUtc': restore_command['completedAtUtc'],
        'recordsVerifiedAtUtc': records_command['completedAtUtc'], 'restoreStartClocks': start_clocks,
        'restoreEndClocks': end_clocks, 'maximumRpcCalls': 50, 'fullCaptureAuthorised': False,
        'deadlineUtc': DEADLINE.isoformat(), 'preflightRemainingSeconds': remaining}
    write_new('clone-creation.json', receipt)
    return receipt


def stop(commands):
    identity = json.loads((EVIDENCE / 'clone-identity.json').read_text())
    inspect_clone(commands, identity['containerId'])
    commands.run(DOCKER + ['stop', '--time', '10', CONTAINER])
    result, _ = commands.run(DOCKER + ['inspect', CONTAINER, '--format', '{{json .State}}'])
    state = json.loads(result.stdout)
    require(state['Running'] is False and state['ExitCode'] == 0, 'PROBE_CLONE_CLEAN_SHUTDOWN_REQUIRED')
    write_new('clone-shutdown.json', {'checkedAtUtc': utc_now(), 'container': CONTAINER,
              'containerId': identity['containerId'], 'state': state})


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('operation', choices=['plan', 'run-approved-pre-a'])
    args = parser.parse_args()
    if args.operation == 'plan':
        print(json.dumps({'status': 'PREPARED_ONLY', 'container': CONTAINER, 'database': DATABASE,
              'maximumRpcCalls': 50, 'stopOnQueryGapMsAbove': 1000, 'secondProbeAuthorised': False,
              'migrationApplied': False, 'fullCaptureAuthorised': False, 'outputRoot': str(EVIDENCE)}, indent=2))
        return
    EVIDENCE.mkdir(parents=True, exist_ok=True)
    commands = Commands()
    try:
        version, _ = commands.run([NODE, '--version'])
        require(version.stdout.decode().strip() == 'v20.19.5', 'PINNED_NODE_VERSION_REQUIRED')
        commands.run([NODE, '--import', str(ROOT / 'node_modules/tsx/dist/loader.mjs'),
                      '--input-type=module', '--eval', 'process.stdout.write("OFFLINE_NODE_LOADER_PASS\\n")'])
        receipt = create(commands)
        print(json.dumps({'cloneStatus': receipt['status'], 'containerId': receipt['containerId'], 'migrationApplied': False}), flush=True)
        commands.run([NODE, '--import', str(ROOT / 'node_modules/tsx/dist/loader.mjs'),
                      str(FIXTURES / 'task1-stall-probe.ts')], timeout=None,
                     env={'PATH': '/usr/local/bin:/usr/bin:/bin', 'TZ': 'UTC', 'NODE_ENV': 'test'})
    finally:
        if (EVIDENCE / 'clone-identity.json').exists():
            stop(commands)
    print(json.dumps({'status': 'PROBE_FINISHED_CLONE_STOPPED', 'fullCaptureRun': False, 'secondProbeRun': False}))


if __name__ == '__main__':
    main()
