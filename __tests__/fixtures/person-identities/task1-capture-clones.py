"""Prepare or manage only the two fresh local Task 1 capture targets.

The plan command is offline. Execution requires separate capture approval and
an operator-supplied remaining runtime estimate and positive safety margin.
No command addresses the frozen baseline container or starts a reader capture.
"""
from pathlib import Path
import argparse
import datetime
import hashlib
import json
import os
import re
import subprocess
import time

from task1_baseline_binding import add_baseline_binding_argument, load_baseline_binding


ROOT = FIXTURES = RECEIPTS = CAPTURE = FROZEN_FILES = MIGRATION = None
DUMP = RECORDS = FROZEN_OUTPUTS = None
MIGRATION_SHA = DUMP_SHA = RECORDS_SHA = OUTPUTS_SHA = HEAD_SHA = IMAGE_ID = None
DEADLINE = MINIMUM_SEQUENCE_SECONDS = MINIMUM_MARGIN_SECONDS = SOURCE_FREEZE_UTC = None
DOCKER = ['/usr/bin/docker', '--host', 'unix:///var/run/docker.sock']
TARGETS = {}


def configure_binding(path):
    """Bind all baseline and run values only after explicit selection."""
    global ROOT, FIXTURES, RECEIPTS, CAPTURE, FROZEN_FILES, MIGRATION
    global DUMP, RECORDS, FROZEN_OUTPUTS, MIGRATION_SHA, DUMP_SHA, RECORDS_SHA, OUTPUTS_SHA
    global HEAD_SHA, IMAGE_ID, DEADLINE, MINIMUM_SEQUENCE_SECONDS, MINIMUM_MARGIN_SECONDS
    global SOURCE_FREEZE_UTC, TARGETS
    binding = load_baseline_binding(path)
    ROOT = Path(binding['workspace'])
    FIXTURES = ROOT / '__tests__/fixtures/person-identities'
    RECEIPTS = Path(binding['runs']['reviewRoot'])
    CAPTURE = RECEIPTS
    frozen = binding['frozen']
    FROZEN_FILES = Path(frozen['root'])
    MIGRATION = Path(binding['migration']['path'])
    MIGRATION_SHA = binding['migration']['sha256']
    DUMP, DUMP_SHA = Path(frozen['dump']['path']), frozen['dump']['sha256']
    RECORDS, RECORDS_SHA = Path(frozen['records']['path']), frozen['records']['sha256']
    FROZEN_OUTPUTS, OUTPUTS_SHA = Path(frozen['outputs']['path']), frozen['outputs']['sha256']
    HEAD_SHA, IMAGE_ID = binding['approvedHead'], binding['imageId']
    freshness = binding['freshness']
    DEADLINE = parse_utc(freshness['deadlineUtc'])
    MINIMUM_SEQUENCE_SECONDS = dict(freshness['minimumSequenceSeconds'])
    MINIMUM_MARGIN_SECONDS = freshness['minimumMarginSeconds']
    SOURCE_FREEZE_UTC = frozen['freezeReceipt']['capturedAtUtc']
    TARGETS = {mode: (target['container'], target['database'])
               for mode, target in binding['runs']['targets'].items()}
    return binding
CATALOG_SQL = """BEGIN READ ONLY; SET LOCAL search_path=pg_catalog;
SELECT jsonb_build_object(
 'personSurfaceTable',to_regclass('public.entity_person_name_surfaces')::text,
 'personPublisher',to_regprocedure('public.publish_person_identities(jsonb)')::text,
 'surfacesPresent',to_regclass('public.entity_person_name_surfaces') IS NOT NULL,
 'publisherPresent',to_regprocedure('public.publish_person_identities(jsonb)') IS NOT NULL);
ROLLBACK;"""
RECORDS_SQL = """BEGIN READ ONLY;
SELECT jsonb_build_object(
 'entities',(SELECT jsonb_agg(to_jsonb(r) ORDER BY r.id) FROM public.entities r),
 'bindings',(SELECT jsonb_agg(to_jsonb(r) ORDER BY r.id) FROM public.entity_authority_bindings r),
 'receipts',(SELECT jsonb_agg(to_jsonb(r) ORDER BY r.id) FROM public.entity_publication_receipts r),
 'bindingVersions',(SELECT coalesce(jsonb_agg(to_jsonb(r)),'[]'::jsonb) FROM public.entity_publication_binding_versions r),
 'registerVersions',(SELECT jsonb_agg(to_jsonb(r) ORDER BY r.id) FROM public.entity_register_versions r),
 'heads',(SELECT jsonb_agg(to_jsonb(r) ORDER BY r.register_id) FROM public.entity_register_heads r),
 'names',(SELECT jsonb_agg(to_jsonb(r) ORDER BY r.identity_key) FROM public.entity_register_names r),
 'observations',(SELECT jsonb_agg(to_jsonb(r) ORDER BY r.id) FROM public.entity_discovery_observations r),
 'connections',(SELECT jsonb_agg(to_jsonb(r) ORDER BY r.id) FROM public.entity_evidence_connections r));
ROLLBACK;"""


def utc_now():
    return datetime.datetime.now(datetime.timezone.utc)


def sha_bytes(data):
    return hashlib.sha256(data).hexdigest()


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def catalog_expected(applied):
    return {
        'personSurfaceTable': 'public.entity_person_name_surfaces' if applied else None,
        'personPublisher': 'public.publish_person_identities(jsonb)' if applied else None,
        'surfacesPresent': applied, 'publisherPresent': applied,
    }


def write_new(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open('x', encoding='utf-8') as handle:
        handle.write(json.dumps(value, indent=2) + '\n')


def parse_utc(value):
    require(isinstance(value, str), 'ACTUAL_UTC_TIMESTAMP_REQUIRED')
    parsed = datetime.datetime.fromisoformat(value.replace('Z', '+00:00'))
    require(parsed.tzinfo is not None and parsed.utcoffset() == datetime.timedelta(0),
            'ACTUAL_UTC_TIMESTAMP_REQUIRED')
    return parsed


def deadline_preflight(estimate, margin, mode):
    minimum = MINIMUM_SEQUENCE_SECONDS[mode]
    require(estimate is not None and estimate >= minimum
            and margin is not None and margin >= MINIMUM_MARGIN_SECONDS,
            'REMAINING_RUNTIME_OR_MARGIN_BELOW_REVIEWED_RESERVATION')
    checked = utc_now()
    remaining = (DEADLINE - checked).total_seconds()
    result = {
        'status': 'GO' if remaining > estimate + margin else 'NO_GO',
        'checkedAtUtc': checked.isoformat(),
        'checkedAtSast': checked.astimezone(datetime.timezone(datetime.timedelta(hours=2))).isoformat(),
        'deadlineUtc': DEADLINE.isoformat(), 'remainingSeconds': remaining,
        'estimatedRemainingSequenceSeconds': estimate, 'safetyMarginSeconds': margin,
        'mode': mode, 'minimumSequenceSeconds': minimum,
        'minimumMarginSeconds': MINIMUM_MARGIN_SECONDS,
        'latestSafeStartUtc': (DEADLINE - datetime.timedelta(seconds=estimate + margin)).isoformat(),
        'comparison': 'remainingSeconds > estimatedRemainingSequenceSeconds + safetyMarginSeconds',
        'estimateSource': 'reviewed 221-operation wall-span projection plus stated setup/scenario/logging allowances; operator may increase reservation',
    }
    require(result['status'] == 'GO', 'FROZEN_FRESHNESS_DEADLINE_NO_GO:' + json.dumps(result))
    return result


class Commands:
    def __init__(self, operation, mode):
        self.operation = operation
        self.mode = mode
        self.sequence = 0
        self.run_id = utc_now().strftime('%Y%m%dT%H%M%S%fZ') + '-' + str(os.getpid())
        self.path = RECEIPTS / (operation + '-' + mode + '-' + self.run_id + '-commands.jsonl')

    def append(self, event):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self.path.open('a', encoding='utf-8') as handle:
            handle.write(json.dumps(event) + '\n')
            handle.flush()
            os.fsync(handle.fileno())

    def run(self, args, data=None, probe=False, timeout=120):
        self.sequence += 1
        command_id = self.run_id + '-' + str(self.sequence).zfill(4)
        record = {
            'commandId': command_id, 'operation': self.operation, 'mode': self.mode,
            'command': args, 'startedAtUtc': utc_now().isoformat(),
            'stdinSha256': sha_bytes(data) if data is not None else None,
            'startupProbe': probe,
        }
        if data is not None and 'psql' in args:
            record['stdinSql'] = data.decode()
        self.append(dict(record, event='STARTED'))
        try:
            result = subprocess.run(args, input=data, capture_output=True, timeout=timeout, check=False)
        except (OSError, subprocess.TimeoutExpired) as error:
            self.append(dict(record, event='FAILED', completedAtUtc=utc_now().isoformat(),
                             error=str(error), exitCode=None))
            raise RuntimeError('STOP_ON_FIRST_COMMAND_FAILURE:' + command_id) from error
        record.update(event='FINISHED', completedAtUtc=utc_now().isoformat(), exitCode=result.returncode,
                      stdout=result.stdout.decode(errors='replace'), stderr=result.stderr.decode(errors='replace'))
        self.append(record)
        require(result.returncode == 0 or probe, 'STOP_ON_FIRST_COMMAND_FAILURE:' + command_id)
        return result, record


def psql(commands, mode, sql, probe=False):
    container, database = TARGETS[mode]
    return commands.run(DOCKER + ['exec', '-i', container, 'psql', '-X', '-qAt', '-U',
                                 'postgres', '-d', database, '-v', 'ON_ERROR_STOP=1',
                                 '-v', 'VERBOSITY=verbose', '-f', '-'], sql.encode(), probe=probe)


def verified_bytes(commands, path, expected):
    result, record = commands.run(['/usr/bin/sha256sum', str(path)])
    require(result.stdout.decode().split()[0] == expected, 'APPROVAL_VOID_FILE_SHA256:' + str(path))
    data = path.read_bytes()
    require(sha_bytes(data) == expected, 'FILE_CHANGED_AFTER_SHA256SUM:' + str(path))
    return data, record


def inspect_target(commands, mode, expected_id=None):
    container, _ = TARGETS[mode]
    output, _ = commands.run(DOCKER + ['inspect', container])
    entries = json.loads(output.stdout)
    require(isinstance(entries, list) and len(entries) == 1, 'EXCLUSIVE_TARGET_INSPECTION_REQUIRED')
    info = entries[0]
    host = info['HostConfig']
    require(re.fullmatch(r'[a-f0-9]{64}', info['Id']) is not None, 'ACTUAL_FULL_CONTAINER_ID_REQUIRED')
    require(expected_id is None or info['Id'] == expected_id, 'FRESH_CLONE_CONTAINER_ID_CHANGED')
    require(info['Name'] == '/' + container and info['State']['Running'], 'EXACT_RUNNING_TARGET_REQUIRED')
    require(info['Image'] == IMAGE_ID, 'PINNED_BASELINE_IMAGE_REQUIRED:' + str(info['Image']))
    require(host['NetworkMode'] == 'none' and not host.get('Binds') and not host.get('PortBindings')
            and not info['Mounts'] and '/var/lib/postgresql/data' in host.get('Tmpfs', {})
            and info['Config']['Labels'].get('openpulse.phase37-task1') == 'true'
            and info['Config']['Labels'].get('openpulse.phase37-clone-gate') == mode + '-clockcorrected',
            'NETWORKLESS_EXCLUSIVE_TMPFS_TARGET_REQUIRED')
    return info, {
        'network': 'none', 'noPorts': True, 'noBinds': True, 'noMounts': True,
        'tmpfs': '/var/lib/postgresql/data', 'phase37Task1Label': True,
    }


def clocks(commands, mode, created):
    container, database = TARGETS[mode]
    container_date, _ = commands.run(DOCKER + ['exec', container, 'date', '-u', '+%Y-%m-%dT%H:%M:%S.%NZ'])
    sql_date, _ = psql(commands, mode, "BEGIN READ ONLY; SELECT jsonb_build_object('database',current_database(),"
                       "'sqlUtc',clock_timestamp()); ROLLBACK;")
    measured = json.loads(sql_date.stdout)
    require(measured['database'] == database, 'EXACT_CLONE_DATABASE_REQUIRED')
    checked = utc_now()
    container_utc = container_date.stdout.decode().strip()
    require(abs((checked - parse_utc(container_utc)).total_seconds()) < 5
            and abs((checked - parse_utc(measured['sqlUtc'])).total_seconds()) < 5,
            'NATIVE_HOST_CONTAINER_SQL_CLOCK_MISMATCH')
    return {
        'createdAtUtc': created, 'checkedAtUtc': checked.isoformat(),
        'checkedAtSast': checked.astimezone(datetime.timezone(datetime.timedelta(hours=2))).isoformat(),
        'containerUtc': container_utc, 'sqlUtc': measured['sqlUtc'],
    }


def logging_settings(commands, mode):
    expected = {'track_functions': 'all', 'log_min_messages': 'log', 'log_timezone': 'UTC',
                'TimeZone': 'UTC', 'logging_collector': 'off', 'log_destination': 'stderr',
                'log_line_prefix': '%m|%p|%a|', 'log_duration': 'off', 'log_statement': 'none'}
    pairs = ','.join("'" + name + "',current_setting('" + name + "')" for name in expected)
    actual, _ = psql(commands, mode, 'BEGIN READ ONLY; SELECT jsonb_build_object(' + pairs + '); ROLLBACK;')
    settings = json.loads(actual.stdout)
    require(settings == expected, 'NATIVE_POSTGRES_LOG_CONFIGURATION_MISMATCH')
    return {'status': 'PASS', 'settings': settings, 'source': 'docker logs stderr',
            'captureDurationLogging': 'reader transport sets PGAPPNAME query ID and PGOPTIONS log_statement=all log_min_duration_statement=0'}


def creation_receipt(mode):
    return RECEIPTS / (mode + '-clone-creation.json')


def require_creation(mode):
    receipt = json.loads(creation_receipt(mode).read_text())
    container, database = TARGETS[mode]
    require(receipt.get('version') == 'task1-local-clone-creation-v1' and receipt.get('status') == 'PASS'
            and receipt.get('mode') == mode and receipt.get('container') == container
            and receipt.get('database') == database and receipt.get('dumpSha256') == DUMP_SHA
            and receipt.get('migrationSha256') == MIGRATION_SHA and receipt.get('migrationApplied') is False
            and receipt.get('catalog') == catalog_expected(False), 'FRESH_UNMIGRATED_CREATION_RECEIPT_REQUIRED')
    require(isinstance(receipt.get('containerId'), str)
            and re.fullmatch(r'[a-f0-9]{64}', receipt['containerId']) is not None,
            'ACTUAL_FULL_CONTAINER_ID_REQUIRED')
    require(receipt.get('isolation') == {
        'network': 'none', 'noPorts': True, 'noBinds': True, 'noMounts': True,
        'tmpfs': '/var/lib/postgresql/data', 'phase37Task1Label': True,
    }, 'FRESH_CLONE_ISOLATION_RECEIPT_REQUIRED')
    restoration = receipt.get('restoration', {})
    require(restoration.get('status') == 'PASS' and restoration.get('fresh') is True
            and restoration.get('recordsMatch') is True and restoration.get('dumpSha256') == DUMP_SHA,
            'FRESH_RESTORE_PROVENANCE_REQUIRED')
    timestamps = receipt['timestamps']
    require(parse_utc(timestamps['createdAtUtc']) <= parse_utc(restoration['restoredAtUtc'])
            <= parse_utc(timestamps['checkedAtUtc']), 'FRESH_RESTORE_TIMESTAMP_ORDER_REQUIRED')
    parse_utc(timestamps['containerUtc'])
    parse_utc(timestamps['sqlUtc'])
    return receipt


def require_head_control():
    creation = require_creation('head')
    summary_bytes = (CAPTURE / 'head-cohort-comparison.json').read_bytes()
    frozen_bytes = FROZEN_OUTPUTS.read_bytes()
    raw_bytes = (CAPTURE / 'head-cohort-reader-outputs.json').read_bytes()
    attestation_bytes = (CAPTURE / 'head-capture-attestation.json').read_bytes()
    telemetry_bytes = (CAPTURE / 'head-capture-telemetry.json').read_bytes()
    return validate_head_control(creation, creation_receipt('head').read_bytes(), summary_bytes,
                                 frozen_bytes, raw_bytes, attestation_bytes, telemetry_bytes, OUTPUTS_SHA)


def validate_head_control(creation, creation_bytes, summary_bytes, frozen_bytes, raw_bytes,
                          attestation_bytes, telemetry_bytes, expected_outputs_sha):
    """Validate the complete B prerequisite from supplied bytes, without I/O."""
    summary = json.loads(summary_bytes)
    require(summary.get('status') == 'PASS' and summary.get('mode') == 'head'
            and summary.get('outputs') == 236 and summary.get('allReadOnly') is True
            and summary.get('fieldsStripped') is False and summary.get('arrayOrderNormalized') is False,
            'EXACT_HEAD_CONTROL_PASS_REQUIRED_BEFORE_B')
    require(sha_bytes(frozen_bytes) == expected_outputs_sha, 'FROZEN_SERIALIZATION_FILE_HASH_CHANGED')
    frozen = json.loads(frozen_bytes)
    raw = json.loads(raw_bytes)
    attestation = json.loads(attestation_bytes)
    telemetry = json.loads(telemetry_bytes)
    require(attestation.get('version') == 'task1-head-capture-attestation-v2'
            and attestation.get('status') == 'PASS' and attestation.get('mode') == 'head'
            and attestation.get('outputs') == 236 and attestation.get('nativeTelemetryStatus') == 'REPORT_ONLY'
            and attestation.get('resultTimingGateStatus') == 'PASS'
            and attestation.get('completionTimingGateStatus') == 'PASS'
            and attestation.get('containerId') == creation['containerId']
            and attestation.get('creationReceiptSha256') == sha_bytes(creation_bytes)
            and attestation.get('comparisonSha256') == sha_bytes(summary_bytes)
            and attestation.get('captureSha256') == sha_bytes(raw_bytes)
            and attestation.get('telemetrySha256') == sha_bytes(telemetry_bytes),
            'HASH_BOUND_HEAD_CAPTURE_ATTESTATION_REQUIRED')
    parse_utc(attestation['completedAtUtc'])
    require(raw.get('status') == 'CAPTURED' and len(raw.get('outputs', [])) == 236
            and len(frozen.get('outputs', [])) == 236
            and isinstance(raw.get('sqlTrace'), list) and bool(raw['sqlTrace'])
            and all(row.get('readOnly') is True for row in raw['sqlTrace']), 'COMPLETE_READ_ONLY_HEAD_CAPTURE_REQUIRED')
    snapshot = attestation.get('resultTimingGateCoverage')
    completion = attestation.get('completionTimingGateCoverage')
    require(isinstance(snapshot, dict) and isinstance(completion, dict)
            and telemetry.get('resultTimingGateCoverage') == snapshot
            and telemetry.get('completionTimingGateCoverage') == completion,
            'HASH_BOUND_HEAD_TIMING_COVERAGES_REQUIRED')
    calls = len(raw['sqlTrace'])
    gated_hashes = snapshot.get('gatedDistinctSqlSha256s')
    integer_fields = ['totalCalls', 'requiredDistinctSql', 'explicitlyExemptDistinctSql',
                      'gatedQueryCount', 'exemptQueryCount', 'unclassifiedQueryCount', 'gatedDistinctSqlCount']
    require(all(type(snapshot.get(field)) is int and snapshot[field] >= 0 for field in integer_fields)
            and snapshot['totalCalls'] == calls
            and snapshot['requiredDistinctSql'] == 19 and snapshot['explicitlyExemptDistinctSql'] == 173
            and snapshot['gatedQueryCount'] + snapshot['exemptQueryCount'] == calls
            and snapshot['unclassifiedQueryCount'] == 0 and snapshot['gatedDistinctSqlCount'] == 19
            and isinstance(gated_hashes, list) and len(gated_hashes) == 19
            and all(isinstance(value, str) and re.fullmatch(r'[a-f0-9]{64}', value) for value in gated_hashes)
            and len(set(gated_hashes)) == 19 and snapshot.get('missingRequiredHeadSqlSha256s') == [],
            'COMPLETE_HEAD_SNAPSHOT_TIMING_COVERAGE_REQUIRED')
    require(all(type(completion.get(field)) is int for field in ['totalCalls', 'gatedQueryCount', 'exemptQueryCount', 'limitMs'])
            and completion['totalCalls'] == calls and completion['gatedQueryCount'] == calls
            and completion['exemptQueryCount'] == 0 and completion['limitMs'] == 1500,
            'COMPLETE_HEAD_COMPLETION_TIMING_COVERAGE_REQUIRED')
    queries = telemetry.get('queries')
    require(telemetry.get('status') == 'MEASURED' and telemetry.get('mode') == 'head'
            and telemetry.get('containerId') == creation['containerId']
            and telemetry.get('comparatorPassed') is True and telemetry.get('validationErrors') == []
            and telemetry.get('captureSha256') == sha_bytes(raw_bytes)
            and telemetry.get('comparisonSha256') == sha_bytes(summary_bytes)
            and isinstance(queries, list) and len(queries) == calls
            and sum(query.get('timingGateStatus') == 'GATED' for query in queries) == snapshot['gatedQueryCount']
            and sum(query.get('timingGateStatus') == 'EXEMPT' for query in queries) == snapshot['exemptQueryCount']
            and all(query.get('completionGateStatus') == 'GATED' for query in queries),
            'CONSISTENT_HEAD_TELEMETRY_REQUIRED')
    observed_gated_hashes = set()
    for query, trace in zip(queries, raw['sqlTrace']):
        gate = query.get('resultTimingGate')
        require(isinstance(gate, dict) and gate.get('sqlSha256') == sha_bytes(trace['sql'].encode())
                and query.get('queryId') == trace.get('queryId')
                and query.get('sql') == trace.get('sql')
                and gate.get('status') == query.get('timingGateStatus'),
                'CONSISTENT_HEAD_PER_CALL_TIMING_CLASSIFICATION_REQUIRED')
        if query['timingGateStatus'] == 'GATED':
            observed_gated_hashes.add(gate['sqlSha256'])
    require(observed_gated_hashes == set(gated_hashes), 'CONSISTENT_HEAD_DISTINCT_TIMING_COVERAGE_REQUIRED')
    for actual, expected in zip(raw['outputs'], frozen['outputs']):
        require(actual.get('label') == expected.get('label')
                and actual.get('serialization') == expected.get('serialization')
                and sha_bytes(actual['serialization'].encode()) == expected.get('sha256'),
                'EXACT_HEAD_SERIALIZATION_MISMATCH')
    return {'status': 'PASS', 'outputs': 236, 'containerId': creation['containerId'],
            'comparisonSha256': sha_bytes(summary_bytes), 'captureSha256': sha_bytes(raw_bytes),
            'attestationSha256': sha_bytes(attestation_bytes)}


def create(mode, estimate, margin):
    require(not creation_receipt(mode).exists(), 'CLONE_CREATION_RECEIPT_ALREADY_EXISTS')
    control = require_head_control() if mode == 'candidate' else None
    preflight = deadline_preflight(estimate, margin, mode)
    commands = Commands('create', mode)
    _, migration_hash = verified_bytes(commands, MIGRATION, MIGRATION_SHA)
    dump, dump_hash = verified_bytes(commands, DUMP, DUMP_SHA)
    records_bytes, _ = verified_bytes(commands, RECORDS, RECORDS_SHA)
    expected = json.loads(records_bytes)
    expected = expected.get('result', expected)
    head, _ = commands.run(['/usr/bin/git', '-C', str(ROOT), 'rev-parse', 'HEAD'])
    require(head.stdout.decode().strip() == HEAD_SHA, 'PINNED_HEAD_SOURCE_CHANGED')
    image, _ = commands.run(DOCKER + ['image', 'inspect', IMAGE_ID, '--format', '{{.Id}}'])
    require(image.stdout.decode().strip() == IMAGE_ID, 'PINNED_BASELINE_IMAGE_UNAVAILABLE')
    container, database = TARGETS[mode]
    names, _ = commands.run(DOCKER + ['ps', '-a', '--filter', 'name=' + container, '--format', '{{.Names}}'])
    require(container not in names.stdout.decode().splitlines(), 'EXCLUSIVE_NEW_CLONE_ALREADY_EXISTS')
    preflight = deadline_preflight(estimate, margin, mode)
    identifier, created = commands.run(DOCKER + ['run', '--pull=never', '--detach', '--name', container,
        '--network=none', '--label', 'openpulse.phase37-task1=true', '--label',
        'openpulse.phase37-clone-gate=' + mode + '-clockcorrected', '--tmpfs', '/var/lib/postgresql/data:rw',
        '-e', 'POSTGRES_DB=' + database, '-e', 'POSTGRES_HOST_AUTH_METHOD=trust', IMAGE_ID,
        'postgres', '-c', 'track_functions=all', '-c', 'log_min_messages=log', '-c', 'log_timezone=UTC',
        '-c', 'logging_collector=off', '-c', 'log_destination=stderr',
        '-c', 'timezone=UTC', '-c', 'log_line_prefix=%m|%p|%a|', '-c', 'log_duration=off', '-c', 'log_statement=none'])
    container_id = identifier.stdout.decode().strip()
    require(re.fullmatch(r'[a-f0-9]{64}', container_id) is not None, 'ACTUAL_FULL_CONTAINER_ID_REQUIRED')
    startup_deadline = time.monotonic() + 60
    while time.monotonic() < startup_deadline:
        inspect_target(commands, mode, container_id)
        process, _ = commands.run(DOCKER + ['exec', container, 'cat', '/proc/1/comm'])
        if process.stdout.decode().strip() == 'postgres':
            ready, _ = psql(commands, mode, 'BEGIN READ ONLY; SELECT current_database(); ROLLBACK;', probe=True)
            if ready.returncode == 0 and ready.stdout.decode().strip() == database:
                break
        time.sleep(0.5)
    else:
        raise RuntimeError('FINAL_POSTGRES_PID1_AND_QUERY_READINESS_FAILED')
    _, isolation = inspect_target(commands, mode, container_id)
    psql(commands, mode, 'DO $$ BEGIN CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; '
         'CREATE ROLE service_role NOLOGIN BYPASSRLS; END $$;')
    _, restored = commands.run(DOCKER + ['exec', '-i', container, 'pg_restore', '--exit-on-error',
        '--single-transaction', '--no-owner', '--no-comments', '-U', 'postgres', '-d', database], dump)
    restored_info, isolation = inspect_target(commands, mode, container_id)
    actual, checked_records = psql(commands, mode, RECORDS_SQL)
    require(json.loads(actual.stdout) == expected, 'RESTORED_BASELINE_RECORDS_MISMATCH')
    catalog, checked_catalog = psql(commands, mode, CATALOG_SQL)
    actual_catalog = json.loads(catalog.stdout)
    require(actual_catalog == catalog_expected(False), 'FRESH_CLONE_MUST_BE_UNMIGRATED')
    timestamps = clocks(commands, mode, created['completedAtUtc'])
    postgres_logging = logging_settings(commands, mode)
    preflight = deadline_preflight(estimate, margin, mode)
    result = {
        'version': 'task1-local-clone-creation-v1', 'status': 'PASS', 'mode': mode,
        'container': container, 'database': database, 'containerId': container_id,
        'dumpSha256': DUMP_SHA, 'migrationSha256': MIGRATION_SHA, 'migrationApplied': False,
        'catalog': actual_catalog, 'isolation': isolation, 'timestamps': timestamps,
        'postgresLogging': postgres_logging, 'deadlinePreflight': preflight,
        'restoration': {'status': 'PASS', 'fresh': True, 'recordsMatch': True,
            'restoredAtUtc': restored['completedAtUtc'], 'dumpSha256': DUMP_SHA, 'dumpPath': str(DUMP),
            'sourceFreezeCapturedAtUtc': SOURCE_FREEZE_UTC, 'recordsSha256': RECORDS_SHA,
            'restoreCommandId': restored['commandId'], 'recordsCheckCommandId': checked_records['commandId']},
        'provenance': {'commandLedger': str(commands.path), 'imageId': restored_info['Image'],
            'migrationHashCommandId': migration_hash['commandId'], 'dumpHashCommandId': dump_hash['commandId'],
            'catalogCommandId': checked_catalog['commandId'], 'headControl': control},
    }
    write_new(creation_receipt(mode), result)
    print(json.dumps(result, indent=2))


def apply_candidate(estimate, margin):
    path = RECEIPTS / 'candidate-apply-receipt.json'
    require(not path.exists(), 'CANDIDATE_APPLICATION_RECEIPT_ALREADY_EXISTS')
    creation = require_creation('candidate')
    control = require_head_control()
    preflight = deadline_preflight(estimate, margin, 'candidate')
    commands = Commands('apply', 'candidate')
    migration, source_hash = verified_bytes(commands, MIGRATION, MIGRATION_SHA)
    text = migration.decode()
    require(len(re.findall(r'^begin;\s*$', text, re.MULTILINE)) == 1
            and len(re.findall(r'^commit;\s*$', text, re.MULTILINE)) == 1
            and text.rstrip().endswith('commit;'), 'REVIEWED_NATIVE_ATOMIC_TRANSACTION_REQUIRED')
    _, isolation = inspect_target(commands, 'candidate', creation['containerId'])
    catalog, _ = psql(commands, 'candidate', CATALOG_SQL)
    require(json.loads(catalog.stdout) == catalog_expected(False), 'CANDIDATE_MUST_BE_UNMIGRATED_BEFORE_APPLY')
    expected_bytes, _ = verified_bytes(commands, RECORDS, RECORDS_SHA)
    expected = json.loads(expected_bytes)
    actual, _ = psql(commands, 'candidate', RECORDS_SQL)
    require(json.loads(actual.stdout) == expected.get('result', expected), 'CANDIDATE_CHANGED_AFTER_FRESH_RESTORE')
    clocks(commands, 'candidate', creation['timestamps']['createdAtUtc'])
    preflight = deadline_preflight(estimate, margin, 'candidate')
    container, database = TARGETS['candidate']
    # The hash-bound migration owns BEGIN/COMMIT; ON_ERROR_STOP exits before COMMIT
    # on failure, closing the connection and rolling back its transaction.
    _, application = commands.run(DOCKER + ['exec', '-i', container, 'psql', '-X', '-qAt', '-U',
        'postgres', '-d', database, '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=verbose', '-f', '-'], migration)
    catalog, checked_catalog = psql(commands, 'candidate', CATALOG_SQL)
    actual_catalog = json.loads(catalog.stdout)
    require(actual_catalog == catalog_expected(True), 'PERSON_CATALOG_CHECKS_FAILED_AFTER_APPLY')
    verified_bytes(commands, MIGRATION, MIGRATION_SHA)
    _, isolation = inspect_target(commands, 'candidate', creation['containerId'])
    timestamps = clocks(commands, 'candidate', creation['timestamps']['createdAtUtc'])
    postgres_logging = logging_settings(commands, 'candidate')
    preflight = deadline_preflight(estimate, margin, 'candidate')
    result = {
        'version': 'task1-local-clone-application-v1', 'status': 'PASS', 'mode': 'candidate',
        'container': container, 'database': database, 'containerId': creation['containerId'],
        'migrationSha256': MIGRATION_SHA, 'dumpSha256': DUMP_SHA, 'migrationApplied': True,
        'application': {'status': 'APPLIED', 'atomic': True, 'stdinSha256': application['stdinSha256'],
            'completedAtUtc': application['completedAtUtc'], 'commandId': application['commandId'],
            'atomicMechanism': 'reviewed-file-BEGIN-COMMIT+psql-ON_ERROR_STOP'},
        'restoration': creation['restoration'], 'catalog': actual_catalog, 'isolation': isolation,
        'timestamps': timestamps, 'postgresLogging': postgres_logging, 'deadlinePreflight': preflight,
        'provenance': {'commandLedger': str(commands.path), 'creationReceipt': str(creation_receipt('candidate')),
            'creationReceiptSha256': sha_bytes(creation_receipt('candidate').read_bytes()),
            'migrationHashCommandId': source_hash['commandId'], 'catalogCommandId': checked_catalog['commandId'],
            'headControl': control},
    }
    write_new(path, result)
    print(json.dumps(result, indent=2))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('operation', choices=['plan', 'create-head', 'create-candidate', 'apply-candidate'])
    add_baseline_binding_argument(parser)
    parser.add_argument('--remaining-sequence-seconds', type=float)
    parser.add_argument('--safety-margin-seconds', type=float)
    args = parser.parse_args()
    configure_binding(args.baseline_binding)
    if args.operation == 'plan':
        print(json.dumps({
            'status': 'PREPARED_ONLY', 'executionPerformed': False, 'approvalEnvironmentSet': False,
            'targets': {mode: {'container': values[0], 'database': values[1]} for mode, values in TARGETS.items()},
            'migrationSha256': MIGRATION_SHA, 'dumpSha256': DUMP_SHA, 'deadlineUtc': DEADLINE.isoformat(),
            'candidateReceipt': str(RECEIPTS / 'candidate-apply-receipt.json'),
            'requiredApproval': 'PERSON_TASK1_CLOCK_DIFF_APPROVAL=approved-fresh-clones',
            'requiredPreflight': 'A >=21600s or B >=18000s plus margin >=3600s; strict deadline comparison before each arm and mutation',
            'sequence': ['create-head', 'separately approved exact HEAD capture', 'create-candidate',
                         'apply-candidate', 'separately approved exact candidate capture'],
            'headCatalogRequired': catalog_expected(False), 'candidateCatalogRequired': catalog_expected(True),
            'successReceipts': 'written exclusively after actual restore/application and catalog checks pass',
        }, indent=2))
        return
    require(os.environ.get('PERSON_TASK1_CLOCK_DIFF_APPROVAL') == 'approved-fresh-clones',
            'CLOCK_DIFF_APPROVAL_REQUIRED')
    mode = 'candidate' if args.operation.endswith('candidate') else 'head'
    deadline_preflight(args.remaining_sequence_seconds, args.safety_margin_seconds, mode)
    if args.operation == 'apply-candidate':
        apply_candidate(args.remaining_sequence_seconds, args.safety_margin_seconds)
    else:
        create(args.operation.removeprefix('create-'), args.remaining_sequence_seconds, args.safety_margin_seconds)


if __name__ == '__main__':
    main()
