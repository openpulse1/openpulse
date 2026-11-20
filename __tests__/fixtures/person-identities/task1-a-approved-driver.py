"""Execute the one approved A capture; candidate operations are never invoked."""
from pathlib import Path
import argparse
import datetime
import hashlib
import importlib.util
import json
import os
import re

ROOT = OUT = RUNNER = CONTAINER = DATABASE = NODE = VERIFY = COMPARATOR = None
BASELINE_BINDING_PATH = None

source = Path(__file__).with_name('task1-capture-clones.py')
spec = importlib.util.spec_from_file_location('approved_a_clone_setup', source)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


def configure_binding(path):
    global ROOT, OUT, RUNNER, CONTAINER, DATABASE, NODE, VERIFY, COMPARATOR, BASELINE_BINDING_PATH
    binding = module.configure_binding(path)
    BASELINE_BINDING_PATH = str(Path(path).resolve())
    ROOT = Path(binding['workspace'])
    approved = binding['runs']['approvedA']
    OUT, RUNNER = Path(approved['outputRoot']), Path(approved['runnerRoot'])
    CONTAINER, DATABASE, NODE = approved['container'], approved['database'], approved['node']
    VERIFY, COMPARATOR = Path(approved['verifier']), Path(approved['comparatorRoot'])
    module.RECEIPTS = OUT
    module.CAPTURE = OUT
    module.TARGETS['head'] = (CONTAINER, DATABASE)
    module.clocks = clocks
    module.Commands = ACommands
    return binding


def write_new(name, value):
    with (OUT / name).open('x') as handle:
        handle.write(json.dumps(value, indent=2) + '\n')


def clocks(commands, mode, created):
    started = datetime.datetime.now(datetime.timezone.utc).isoformat()
    date, _ = commands.run(module.DOCKER + ['exec', CONTAINER, 'date', '-u', '+%Y-%m-%dT%H:%M:%SZ'])
    container_utc = date.stdout.decode().strip()
    module.require(re.fullmatch(r'\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z', container_utc) is not None,
                   'CONTAINER_CLOCK_INVALID')
    sql, _ = module.psql(commands, mode, "BEGIN READ ONLY; SELECT jsonb_build_object('database',current_database(),"
        "'sqlUtc',clock_timestamp(),'sqlNow',now(),'statementTimestamp',statement_timestamp()); ROLLBACK;")
    measured = json.loads(sql.stdout)
    module.require(measured['database'] == DATABASE, 'EXACT_A_DATABASE_REQUIRED')
    return {'createdAtUtc': created, 'checkedAtUtc': datetime.datetime.now(datetime.timezone.utc).isoformat(),
            'hostStartedAtUtc': started, 'containerUtc': container_utc, 'containerClockPrecision': 'one-second resolution',
            'sqlUtc': measured['sqlUtc'], 'sqlNow': measured['sqlNow'], 'statementTimestamp': measured['statementTimestamp']}


original_commands = module.Commands


class ACommands(original_commands):
    def run(self, args, data=None, probe=False, timeout=120):
        if 'pg_restore' in args:
            write_new('restore-start-clocks.json', clocks(self, 'head', self.created_at))
        result, record = super().run(args, data=data, probe=probe, timeout=timeout)
        if 'run' in args and '--detach' in args:
            self.created_at = record['completedAtUtc']
            write_new('a-container-identity.json', {'container': CONTAINER, 'containerId': result.stdout.decode().strip(),
                      'createdAtUtc': self.created_at})
        if 'pg_restore' in args:
            write_new('restore-end-clocks.json', clocks(self, 'head', self.created_at))
        return result, record


def verify_regions(commands, name):
    commands.run([NODE, str(VERIFY), str(COMPARATOR), str(RUNNER), str(OUT / name)])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    module.add_baseline_binding_argument(parser)
    args = parser.parse_args()
    configure_binding(args.baseline_binding)
    module.require('PERSON_TASK1_COHORT_GATE' not in os.environ, 'COHORT_GATE_MUST_REMAIN_ABSENT')
    module.require(not (OUT / 'a-execution-intent.json').exists(), 'NO_A_RETRY_AUTHORISED')
    preparation = json.loads((OUT / 'prepared-head-source-manifest.json').read_text())
    for name, expected in preparation['runnerHashes'].items():
        module.require(hashlib.sha256((RUNNER / name).read_bytes()).hexdigest() == expected,
                       'PREPARED_A_SOURCE_CHANGED:' + name)
    write_new('a-execution-intent.json', {'scope': 'one fresh A only', 'createdAtUtc': module.utc_now().isoformat(),
              'candidateApproved': False, 'bApproved': False, 'cohortGateSet': False})
    commands = ACommands('a-start-and-closeout', 'head')
    try:
        version, _ = commands.run([NODE, '--version'])
        module.require(version.stdout.decode().strip() == 'v20.19.5', 'PINNED_NODE_VERSION_REQUIRED')
        commands.run([NODE, '--import', str(ROOT / 'node_modules/tsx/dist/loader.mjs'), '--input-type=module',
                      '--eval', 'process.stdout.write("OFFLINE_NODE_LOADER_PASS\\n")'])
        verify_regions(commands, 'region-before-restore.json')
        module.create('head', 21600, 3600)
        receipt = json.loads((OUT / 'head-clone-creation.json').read_text())
        capture_start = clocks(commands, 'head', receipt['timestamps']['createdAtUtc'])
        verify_regions(commands, 'region-at-a-start.json')
        deadline = module.deadline_preflight(21600, 3600, 'head')
        write_new('a-start-preflight.json', {'deadline': deadline, 'clocks': capture_start,
                  'containerId': receipt['containerId'], 'migrationApplied': False})
        print(json.dumps({'aStartPreflight': 'PASS', 'deadline': deadline, 'containerId': receipt['containerId']}), flush=True)
        commands.run(['/usr/bin/env', '-i', 'PATH=/usr/local/bin:/usr/bin:/bin', 'TZ=UTC', 'NODE_ENV=test',
                      'PERSON_TASK1_CLOCK_DIFF_APPROVAL=approved-fresh-clones', NODE,
                      '--import', str(ROOT / 'node_modules/tsx/dist/loader.mjs'),
                      str(RUNNER / 'task1-a-command-wrapper.mjs'),
                      '--baseline-binding', BASELINE_BINDING_PATH], timeout=None)
    finally:
        identity_path = OUT / 'a-container-identity.json'
        if identity_path.exists():
            identity = json.loads(identity_path.read_text())
            try:
                write_new('a-end-clocks.json', clocks(commands, 'head', identity['createdAtUtc']))
            finally:
                module.inspect_target(commands, 'head', identity['containerId'])
                commands.run(module.DOCKER + ['stop', '--time', '10', CONTAINER])
                result, _ = commands.run(module.DOCKER + ['inspect', CONTAINER, '--format', '{{json .State}}'])
                state = json.loads(result.stdout)
                module.require(state['Running'] is False and state['ExitCode'] == 0, 'A_CLONE_CLEAN_SHUTDOWN_REQUIRED')
                write_new('a-clone-shutdown.json', {'containerId': identity['containerId'], 'state': state})
    print(json.dumps({'status': 'A_FINISHED_CLONE_STOPPED', 'candidateCreated': False, 'bRun': False}))


if __name__ == '__main__':
    main()
