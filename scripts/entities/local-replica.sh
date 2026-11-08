#!/usr/bin/env bash
# I restore a bounded held-source selection into an owned, network-isolated replica.
# plan is read-only; apply and stop require the exact confirmation yes on stdin.
set -euo pipefail
set +x
umask 077
REPLICA_ROOT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)
exec python3 /dev/fd/3 "$REPLICA_ROOT" "$@" 3<<'PY'
import argparse
import hashlib
import json
import os
import re
import secrets
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(sys.argv[1]).resolve()
EVIDENCE = Path('/home/lunga/openpulse-evidence/two-batch-20261105').resolve()
DUMP = Path('/home/lunga/openpulse-evidence-private/rehearsal-restore-20261105T011540Z/openpulse.dump').resolve()
IMAGE = 'openpulse-restore-test:pg17'
DATABASE = 'two_batch'
LABEL = 'openpulse.two-batch.local-replica'
WORKTREE_LABEL = 'openpulse.two-batch.worktree'
DOCKER = ['/usr/bin/docker', '--host', 'unix:///var/run/docker.sock']
MIGRATION_PREFIXES = ['20261017010000_', '20261105090000_', '20261105100000_', '20261105110000_', '20261106090000_', '20261107100000_', '20261107110000_', '20261107120000_', '20261107130000_', '20261107140000_', '20261107150000_', '20261107170000_']
IDENTIFIER = re.compile(r'^[a-z_][a-z_0-9]*$')
RELEASE_INGESTION_VERSION = 'prepared_chunks_v1+document_record_chunks_v1'
CHILD_ENV = {key: os.environ[key] for key in ('PATH', 'HOME', 'USER', 'LANG', 'LC_ALL') if key in os.environ}


def digest(path):
    hasher = hashlib.sha256()
    with path.open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            hasher.update(block)
    return hasher.hexdigest()


def fail(code):
    raise RuntimeError(code)


def literal(value):
    return "'" + value.replace("'", "''") + "'"


def identifier(value):
    return '"' + value.replace('"', '""') + '"'


def capture(args, timeout=90):
    result = subprocess.run(DOCKER + args, env=CHILD_ENV, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, timeout=timeout)
    if result.returncode:
        fail('LOCAL_DOCKER_READ_FAILED')
    return result.stdout


def sql(container, statement, log=None):
    result = subprocess.run(DOCKER + ['exec', '-i', container, 'psql', '-X', '-qAt',
                            '-U', 'postgres', '-d', DATABASE, '-v', 'ON_ERROR_STOP=1'],
                            input=statement.encode(), env=CHILD_ENV, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, timeout=600)
    if log:
        log.write_bytes(result.stdout + result.stderr)
    if result.returncode:
        fail('LOCAL_SQL_FAILED')
    return result.stdout.decode().strip()


def confirm(action):
    print(action + '; type yes: ', end='', flush=True)
    if sys.stdin.readline().strip() != 'yes':
        fail('EXACT_YES_REQUIRED_NOTHING_CHANGED')


def owned(container, image_id):
    info = json.loads(capture(['inspect', container]))[0]
    labels = info['Config'].get('Labels') or {}
    mounts = info.get('Mounts') or []
    dump_mounts = [item for item in mounts if item.get('Type') == 'bind']
    if (labels.get(LABEL) != 'true' or labels.get(WORKTREE_LABEL) != str(ROOT)
            or info['HostConfig']['NetworkMode'] != 'none'
            or info['HostConfig'].get('PortBindings')
            or info['Image'] != image_id
            or len(dump_mounts) != 1
            or Path(dump_mounts[0]['Source']).resolve() != DUMP
            or dump_mounts[0]['Destination'] != '/source/openpulse.dump'
            or dump_mounts[0]['RW']
            or any(item.get('Type') not in ('bind', 'tmpfs') for item in mounts)
            or '/var/lib/postgresql/data' not in (info['HostConfig'].get('Tmpfs') or {})):
        fail('OWNED_ISOLATED_LOCAL_REPLICA_REQUIRED')
    return info


def restore_output(container, args, destination, log):
    with destination.open('wb') as output, log.open('wb') as error:
        result = subprocess.run(DOCKER + ['exec', container, 'pg_restore'] + args
                                + ['/source/openpulse.dump'], env=CHILD_ENV,
                                stdout=output, stderr=error, timeout=600)
    if result.returncode:
        fail('DUMP_EXTRACTION_FAILED_PRIVATE_LOG_RETAINED')


def table_dependencies(schema):
    dependencies = []
    for match in re.finditer(
            r'ALTER TABLE ONLY ([\w.]+)\s+ADD CONSTRAINT [^;]*?FOREIGN KEY \(([^)]+)\)\s+'
            r'REFERENCES ([\w.]+)\(([^)]+)\)[^;]*;', schema):
        child, columns, parent, parent_columns = match.groups()
        if not child.startswith('public.') or not parent.startswith('public.'):
            continue
        dependencies.append((child[7:], [value.strip().strip('"') for value in columns.split(',')],
                             parent[7:], [value.strip().strip('"') for value in parent_columns.split(',')]))
    return dependencies


def decode_copy(value):
    if value == r'\N':
        return None
    escapes = {'b': '\b', 'f': '\f', 'n': '\n', 'r': '\r', 't': '\t', 'v': '\v'}
    return re.sub(r'\\([0-7]{1,3}|x[0-9A-Fa-f]{1,2}|.)',
                  lambda match: chr(int(match[1][1:], 16)) if match[1].startswith('x')
                  else chr(int(match[1], 8)) if match[1].isdigit()
                  else escapes.get(match[1], match[1]), value)


def select_rows(container, wanted, rows, columns, private, round_number):
    args = DOCKER + ['exec', container, 'pg_restore', '--data-only', '--no-owner', '--no-privileges',
                    '--schema=public', '--file=-']
    for table in sorted(wanted):
        args += ['--table=' + table]
    args += ['/source/openpulse.dump']
    with (private / ('extract-' + str(round_number) + '.log')).open('wb') as errors:
        child = subprocess.Popen(args, env=CHILD_ENV, stdout=subprocess.PIPE, stderr=errors)
        table = None
        current_columns = []
        try:
            for raw in child.stdout:
                text = raw.decode('utf-8')
                match = re.match(r'^COPY public\.([a-z_][a-z_0-9]*) \(([^)]+)\) FROM stdin;', text)
                if match:
                    table = match[1]
                    current_columns = [value.strip().strip('"') for value in match[2].split(',')]
                    if table in wanted:
                        columns[table] = current_columns
                    continue
                if text.rstrip('\r\n') == r'\.':
                    table = None
                    continue
                if table not in wanted:
                    continue
                values = text.rstrip('\r\n').split('\t')
                if len(values) != len(current_columns):
                    fail('DUMP_COPY_SHAPE_INVALID')
                record = dict(zip(current_columns, map(decode_copy, values)))
                if any(all(record.get(key) == value for key, value in rule.items()) for rule in wanted[table]):
                    key = hashlib.sha256(raw).hexdigest()
                    rows.setdefault(table, {})[key] = (raw, record)
                    if len(rows[table]) > 200:
                        fail('LOCAL_REPLICA_TABLE_ROW_BOUND_EXCEEDED')
            if child.wait(timeout=600):
                fail('DUMP_DATA_EXTRACTION_FAILED_PRIVATE_LOG_RETAINED')
        finally:
            if child.poll() is None:
                child.kill()
                child.wait()


def add_rule(wanted, table, rule):
    if not IDENTIFIER.fullmatch(table) or any(not IDENTIFIER.fullmatch(key) for key in rule):
        fail('UNEXPECTED_RELATION_IDENTIFIER')
    rules = wanted.setdefault(table, [])
    if rule not in rules:
        rules.append(rule)
    if len(rules) > 200 or sum(map(len, wanted.values())) > 2000:
        fail('LOCAL_REPLICA_SELECTION_BOUND_EXCEEDED')


def selected_data(container, selection, schema, private):
    wanted, rows, columns = {}, {}, {}
    for table, ids in selection['tables'].items():
        for value in ids:
            add_rule(wanted, table, {'id': value})
    fks = table_dependencies(schema)
    for round_number in range(1, 9):
        before = json.dumps(wanted, sort_keys=True)
        select_rows(container, wanted, rows, columns, private, round_number)
        for child, child_columns, parent, parent_columns in fks:
            for _raw, record in rows.get(child, {}).values():
                values = [record.get(column) for column in child_columns]
                if all(value is not None for value in values):
                    add_rule(wanted, parent, dict(zip(parent_columns, values)))
        # I retain the real enrichment guard's run and staging inputs for selected release chunks.
        # The guard reads staging only for this ingestion version; if the dump has no such row it stays refused.
        for _raw, record in rows.get('knowledge_chunks', {}).values():
            run = record.get('ingestion_batch_id')
            if run:
                add_rule(wanted, 'knowledge_ingestion_runs', {'id': run})
                if record.get('ingestion_version') == RELEASE_INGESTION_VERSION:
                    add_rule(wanted, 'knowledge_chunk_staging',
                             {'ingestion_run_id': run, 'chunk_index': record['chunk_index']})
        if json.dumps(wanted, sort_keys=True) == before:
            break
    else:
        fail('FOREIGN_KEY_CLOSURE_DEPTH_EXCEEDED')
    for table, rules in wanted.items():
        for rule in rules:
            if not any(all(record.get(key) == value for key, value in rule.items())
                       for _raw, record in rows.get(table, {}).values()):
                (private / 'selection-gap.json').write_text(json.dumps({'table': table, 'rule': rule}) + '\n')
                fail('SELECTED_SOURCE_OR_REQUIRED_PARENT_MISSING')
    pending, ordered = set(rows), []
    edges = {(child, parent) for child, _columns, parent, _parent_columns in fks
             if child in pending and parent in pending and child != parent}
    if 'knowledge_chunks' in pending and 'knowledge_chunk_staging' in pending:
        edges.add(('knowledge_chunks', 'knowledge_chunk_staging'))
    while pending:
        ready = sorted(table for table in pending if not any(child == table and parent in pending
                                                           for child, parent in edges))
        if not ready:
            fail('SELECTED_DATA_DEPENDENCY_CYCLE')
        ordered.extend(ready)
        pending.difference_update(ready)
    counts = {}
    for table in ordered:
        payload = ('COPY public.' + table + ' (' + ','.join(columns[table]) + ') FROM stdin;\n').encode()
        payload += b''.join(raw for raw, _record in rows[table].values()) + b'\\.\n'
        (private / (table + '.copy.sql')).write_bytes(payload)
        result = subprocess.run(DOCKER + ['exec', '-i', container, 'psql', '-X', '-q',
                                '-U', 'postgres', '-d', DATABASE, '-v', 'ON_ERROR_STOP=1', '-1'],
                                input=payload, env=CHILD_ENV, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=600)
        (private / (table + '.restore.log')).write_bytes(result.stdout + result.stderr)
        if result.returncode:
            fail('SELECTED_DATA_RESTORE_REFUSED_PRIVATE_LOG_RETAINED')
        count = int(sql(container, 'select count(*) from public.' + table + ';'))
        if count != len(rows[table]):
            fail('SELECTED_DATA_COUNT_MISMATCH')
        counts[table] = count
    return counts


def run():
    parser = argparse.ArgumentParser(description='I prepare an isolated held-source replica without network access.')
    parser.add_argument('mode', choices=['plan', 'apply', 'stop'])
    parser.add_argument('--container', required=True)
    parser.add_argument('--dump', default=str(DUMP))
    parser.add_argument('--selection')
    parser.add_argument('--out', required=True)
    args = parser.parse_args(sys.argv[2:])
    if ROOT not in (Path('/home/lunga/openpulse-worktrees/two-batch-20261105'), Path('/home/lunga/openpulse-worktrees/two-batch-rehearsal-20261107')):
        fail('ASSIGNED_TWO_BATCH_WORKTREE_REQUIRED')
    if not re.fullmatch(r'openpulse-two-batch-[a-z0-9][a-z0-9-]{0,50}', args.container):
        fail('OWNED_LOCAL_CONTAINER_NAME_REQUIRED')
    out = Path(args.out).resolve()
    if not out.is_relative_to(EVIDENCE) or out == EVIDENCE:
        fail('RUN_OUTPUT_UNDER_REQUESTED_EVIDENCE_REQUIRED')
    if Path(args.dump).resolve() != DUMP or not DUMP.is_file() or DUMP.is_symlink():
        fail('APPROVED_READ_ONLY_DUMP_REQUIRED')
    image_id = json.loads(capture(['image', 'inspect', IMAGE]))[0]['Id']
    if args.mode == 'stop':
        owned(args.container, image_id)
        confirm('Remove only this owned disposable local replica ' + args.container)
        capture(['rm', '-f', args.container])
        print(json.dumps({'status': 'removed', 'container': args.container}))
        return
    if not args.selection:
        fail('BOUNDED_SOURCE_SELECTION_REQUIRED')
    selection_path = Path(args.selection).resolve()
    if not selection_path.is_relative_to(EVIDENCE) or not selection_path.is_file():
        fail('PRIVATE_LOCAL_SELECTION_UNDER_EVIDENCE_REQUIRED')
    selection = json.loads(selection_path.read_text())
    if (set(selection) != {'version', 'tables'} or selection['version'] != 'entity-m1-replica-selection-v1'
            or not isinstance(selection['tables'], dict) or not 1 <= len(selection['tables']) <= 12):
        fail('INVALID_BOUNDED_SOURCE_SELECTION')
    for table, values in selection['tables'].items():
        if (not IDENTIFIER.fullmatch(table) or not isinstance(values, list) or not 1 <= len(values) <= 200
                or any(not isinstance(value, str) or not 1 <= len(value) <= 256 or '\n' in value or '\r' in value for value in values)
                or len(set(values)) != len(values)):
            fail('INVALID_BOUNDED_SOURCE_SELECTION')
    migrations = []
    for prefix in MIGRATION_PREFIXES:
        found = list((ROOT / 'supabase/migrations').glob(prefix + '*.sql'))
        if len(found) != 1:
            fail('EXACT_REQUIRED_MIGRATION_MISSING_OR_AMBIGUOUS')
        migrations.append({'file': str(found[0].relative_to(ROOT)), 'sha256': digest(found[0])})
    dump_hash = digest(DUMP)
    summary = {'version': 'entity-m1-local-replica-v1', 'container': args.container, 'database': DATABASE,
               'image': IMAGE, 'imageId': image_id, 'dumpSha256': dump_hash, 'worktree': str(ROOT),
               'selectionSha256': digest(selection_path), 'migrations': migrations,
               'networkMode': 'none', 'dataTmpfs': True, 'dumpReadOnly': True}
    if args.mode == 'plan':
        print(json.dumps({**summary, 'mode': 'plan', 'requestedCounts': {key: len(value) for key, value in selection['tables'].items()},
                          'schema': 'full', 'guardsAndTriggers': 'retained', 'ownershipRestored': False}, indent=2))
        return
    existing = capture(['ps', '-aq', '--filter', 'name=^/' + args.container + '$']).decode().strip()
    if existing or out.exists():
        fail('FRESH_CONTAINER_AND_RUN_OUTPUT_REQUIRED')
    confirm('Create and restore the isolated local replica ' + args.container)
    out.mkdir(parents=True, mode=0o700)
    private = out / 'private'
    private.mkdir(mode=0o700)
    startup_env = dict(CHILD_ENV, POSTGRES_PASSWORD=secrets.token_urlsafe(32))
    command = DOCKER + ['run', '--pull=never', '-d', '--rm', '--network', 'none', '--name', args.container,
                       '--label', LABEL + '=true', '--label', WORKTREE_LABEL + '=' + str(ROOT),
                       '--memory=3g', '--cpus=2', '--shm-size=256m',
                       '--tmpfs', '/var/lib/postgresql/data:rw,mode=0700,size=1536m',
                       '--tmpfs', '/replica:rw,mode=0700,size=256m',
                       '--mount', 'type=bind,source=' + str(DUMP) + ',target=/source/openpulse.dump,readonly',
                       '-e', 'POSTGRES_PASSWORD', '-e', 'POSTGRES_DB=' + DATABASE, image_id]
    with (private / 'container-start.log').open('wb') as log:
        result = subprocess.run(command, env=startup_env, stdout=log, stderr=log, timeout=120)
    if result.returncode:
        fail('LOCAL_CONTAINER_START_FAILED')
    owned(args.container, image_id)
    for _attempt in range(120):
        ready = subprocess.run(DOCKER + ['exec', args.container, 'pg_isready', '-U', 'postgres', '-d', DATABASE, '-q'],
                               env=CHILD_ENV, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        if ready.returncode == 0:
            break
        time.sleep(1)
    else:
        fail('LOCAL_POSTGRES_START_DEADLINE')
    schema_path = private / 'dump-schema.sql'
    restore_output(args.container, ['--schema-only', '--no-owner', '--file=-'], schema_path, private / 'schema-extract.log')
    schema = schema_path.read_text()
    roles = {'anon', 'authenticated', 'service_role'}
    for block in re.split(r'(?m)^--\n-- Name: ', schema)[1:]:
        header = block.splitlines()[0]
        if not any('; Type: ' + kind + ';' in header for kind in ('ACL', 'DEFAULT ACL', 'POLICY')):
            continue
        clauses = re.findall(r'(?m)^(?:GRANT[^\n]*?\bTO|REVOKE[^\n]*?\bFROM|ALTER DEFAULT PRIVILEGES[^\n]*?\bTO)\s+([^;\n]+);', block)
        clauses += re.findall(r'\bFOR ROLE\s+("(?:[^"]|"")*"|[a-z_][a-z_0-9@.]*)', block)
        if '; Type: POLICY;' in header:
            clauses += re.findall(r'\bTO\s+([^;]+?)(?:\s+USING\b|\s+WITH CHECK\b|;)', block)
        for clause in clauses:
            clause = re.sub(r'\s+WITH GRANT OPTION$', '', clause)
            for token in re.findall(r'"(?:[^"]|"")*"|[a-z_][a-z_0-9@.]*', clause):
                role = token.strip('"').replace('""', '"')
                if role.lower() not in ('public', 'current_user', 'session_user'):
                    roles.add(role)
    statements = []
    for role in sorted(roles):
        statements.append('do $$ begin if not exists(select 1 from pg_roles where rolname=' + literal(role)
                          + ') then create role ' + identifier(role) + ' nologin'
                          + (' bypassrls' if role == 'service_role' else '') + '; end if; end $$;')
    sql(args.container, '\n'.join(statements), private / 'roles.log')
    sql(args.container, schema, private / 'schema-restore.log')
    expected_triggers = set()
    for block in re.split(r'(?m)^--\n-- Name: ', schema)[1:]:
        header = block.splitlines()[0]
        match = re.match(r'([^;]+); Type: TRIGGER; Schema: ([^;]+);', header)
        if match:
            parts = match[1].split()
            if len(parts) != 2:
                fail('UNEXPECTED_TRIGGER_IDENTITY_IN_DUMP')
            expected_triggers.add(match[2] + '.' + '.'.join(parts))
    restored_triggers = json.loads(sql(args.container, "select coalesce(jsonb_agg(jsonb_build_object("
        "'id',n.nspname||'.'||c.relname||'.'||t.tgname,'enabled',t.tgenabled)),'[]'::jsonb) "
        "from pg_trigger t join pg_class c on c.oid=t.tgrelid join pg_namespace n on n.oid=c.relnamespace "
        "where not t.tgisinternal and n.nspname not like 'pg_%';"))
    if (expected_triggers != {row['id'] for row in restored_triggers}
            or any(row['enabled'] == 'D' for row in restored_triggers)
            or sql(args.container, "select rolbypassrls from pg_roles where rolname='service_role';") != 't'):
        fail('ORIGINAL_GUARDS_OR_LOCAL_APPLICATION_ROLE_NOT_RESTORED')
    counts = selected_data(args.container, selection, schema, private)
    for migration in migrations:
        path = ROOT / migration['file']
        if digest(path) != migration['sha256']:
            fail('MIGRATION_CHANGED_DURING_LOCAL_RESTORE')
        sql(args.container, path.read_text(), private / (path.stem + '.log'))
    if digest(DUMP) != dump_hash:
        fail('SOURCE_DUMP_CHANGED_DURING_READ')
    if digest(selection_path) != summary['selectionSha256']:
        fail('SELECTION_CHANGED_DURING_LOCAL_RESTORE')
    owned(args.container, image_id)
    summary.update({'schemaSha256': digest(schema_path), 'dataCounts': counts, 'status': 'ready',
                    'schema': 'full', 'guardsAndTriggers': 'retained', 'ownershipRestored': False,
                    'createdNoLoginRoles': len(roles), 'restoredOriginalTriggers': len(expected_triggers)})
    (out / 'replica-manifest.json').write_text(json.dumps(summary, indent=2) + '\n')
    print(json.dumps(summary, indent=2))


try:
    run()
except (RuntimeError, ValueError, KeyError, OSError, subprocess.SubprocessError) as error:
    safe = str(error) if isinstance(error, RuntimeError) else 'LOCAL_REPLICA_OPERATION_FAILED_PRIVATE_OUTPUT_RETAINED'
    print(safe, file=sys.stderr)
    sys.exit(1)
PY
