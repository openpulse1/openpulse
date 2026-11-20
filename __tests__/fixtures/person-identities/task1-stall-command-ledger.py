"""Retain exact execution calls, returned results and nested local command records."""
import argparse
from collections import Counter
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path



OUTPUT = Path('/home/lunga/openpulse-evidence-private/main-reconcile-20261108/tree/__tests__/fixtures/person-identities/stall-investigation-20261020')
CALL_TYPES = {'function_call', 'custom_tool_call'}
RESULT_TYPES = {'function_call_output', 'custom_tool_call_output'}
EXECUTION_TOOLS = {'exec', 'functions.exec', 'wait', 'functions.wait', 'exec_command', 'write_stdin', 'apply_patch'}


def digest(data):
    return hashlib.sha256(data).hexdigest()


def decoded_results(value):
    if isinstance(value, list):
        results = []
        for block in value:
            if isinstance(block, dict) and isinstance(block.get('text'), str):
                results.extend(decoded_results(block['text']))
        return results
    if not isinstance(value, str):
        return []
    decoder = json.JSONDecoder()
    cursor, results = 0, []
    while cursor < len(value):
        positions = [position for position in (value.find('{', cursor), value.find('[', cursor)) if position >= 0]
        if not positions:
            break
        cursor = min(positions)
        try:
            parsed, cursor = decoder.raw_decode(value, cursor)
        except json.JSONDecodeError:
            cursor += 1
            continue
        def visit(item):
            if isinstance(item, dict):
                if 'exit_code' in item or 'session_id' in item:
                    results.append(item)
                for key, child in item.items():
                    if key not in ('output', 'text'):
                        visit(child)
            elif isinstance(item, list):
                for child in item:
                    visit(child)
        visit(parsed)
    return results


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source', type=Path, required=True, help='Explicit private execution ledger input')
    parser.add_argument('--name', default='command-ledger-closeout.json')
    args = parser.parse_args()
    if Path(args.name).name != args.name:
        raise RuntimeError('FIXTURE_OUTPUT_FILENAME_REQUIRED')
    cutoff = datetime.now(timezone.utc).isoformat()
    data = args.source.read_bytes()
    calls, by_id, shell_commands, invalid_lines, excluded = [], {}, [], [], []
    for line_number, raw in enumerate(data.splitlines(), 1):
        try:
            row = json.loads(raw)
        except json.JSONDecodeError:
            invalid_lines.append({'line': line_number, 'sha256': digest(raw)})
            continue
        payload = row.get('payload', {})
        timestamp = row.get('timestamp')
        if row.get('type') == 'response_item' and payload.get('type') in CALL_TYPES:
            if payload.get('name') not in EXECUTION_TOOLS:
                continue
            item = {'index': len(calls) + 1, 'line': line_number, 'timestamp': timestamp,
                    'rawLineSha256': digest(raw), 'exactCall': payload, 'results': []}
            calls.append(item)
            by_id[payload.get('call_id')] = item
        elif row.get('type') == 'response_item' and payload.get('type') in RESULT_TYPES:
            parent = by_id.get(payload.get('call_id'))
            if parent is not None:
                parent['results'].append({'line': line_number, 'timestamp': timestamp,
                    'rawLineSha256': digest(raw), 'exactResult': payload,
                    'decodedExecutionResults': decoded_results(payload.get('output'))})
        elif row.get('type') == 'event_msg' and payload.get('type') == 'item_completed':
            item = payload.get('item', {})
            if item.get('type') == 'CommandExecution':
                if 'task1-stall-command-ledger.py --name' in item.get('command', ''):
                    continue
                shell_commands.append({'line': line_number, 'timestamp': timestamp,
                    'rawLineSha256': digest(raw), 'exactExecution': item})
    nonzero = []
    if calls:
        final_call = calls[-1]
        invocation = (final_call['exactCall'].get('input') or '') + (final_call['exactCall'].get('arguments') or '')
        if not final_call['results'] and 'task1-stall-command-ledger.py --name' in invocation:
            excluded.append(dict(final_call, reason='Final extraction is outside its own input snapshot.'))
            calls.pop()
    for call in calls:
        for result in call['results']:
            for decoded in result['decodedExecutionResults']:
                if isinstance(decoded.get('exit_code'), int) and decoded['exit_code'] != 0:
                    nonzero.append({'callIndex': call['index'], 'exitCode': decoded['exit_code'], 'result': decoded})
    artifacts = []
    for name in ['clone-commands.jsonl', 'full-lint-command-result.json', 'clone-creation.json',
                 'clone-shutdown.json', 'region-recomputation-closeout.json', 'evidence-overlay-dependency-review.json',
                 'full-lint-closeout.command-result.json', 'stall-launch-boundary.json', 'deadline-report.json',
                 'head-source-closeout.json', 'preservation-final-pre-a-stop.json']:
        artifact = OUTPUT / name
        payload = artifact.read_bytes()
        artifacts.append({'path': str(artifact), 'bytes': len(payload), 'sha256': digest(payload)})
    report = {'status': 'EXACT_EXECUTION_LEDGER', 'cutoffUtc': cutoff,
        'source': {'path': str(args.source), 'bytes': len(data), 'sha256': digest(data)},
        'coverageLimit': 'Only persisted execution calls/results and command completion records are retained. '
                         'Truncated tool output remains truncated. Reasoning and conversation bodies are excluded. '
                         'The final extraction invocation is listed separately; its result follows this snapshot.',
        'summary': {'toolCalls': len(calls), 'nestedShellExecutions': len(shell_commands),
                    'callNames': dict(Counter(call['exactCall']['name'] for call in calls)),
                    'unreturnedCalls': [call['index'] for call in calls if not call['results']],
                    'nonzeroResults': len(nonzero),
                    'nestedNonzeroResults': len([item for item in shell_commands
                        if isinstance(item['exactExecution'].get('exit_code'), int)
                        and item['exactExecution']['exit_code'] != 0])},
        'calls': calls, 'shellCommands': shell_commands, 'nonzeroResults': nonzero,
        'excludedExtractionCalls': excluded, 'nestedEvidenceLedgers': artifacts, 'invalidLines': invalid_lines}
    output = OUTPUT / args.name
    with output.open('x', encoding='utf-8') as handle:
        handle.write(json.dumps(report, indent=2) + '\n')
    print(json.dumps({'output': str(output), 'sha256': digest(output.read_bytes()), **report['summary']}, indent=2))


if __name__ == '__main__':
    main()
