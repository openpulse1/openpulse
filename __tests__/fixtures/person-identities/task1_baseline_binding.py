"""Read explicit, versioned capture bindings without execution or mutation."""
from pathlib import Path
import argparse
import hashlib
import datetime
import json
import re


SCHEMA_PATH = Path(__file__).resolve().parent / 'baseline-bindings/schema.json'
REFERENCE_PATH = Path('/home/lunga/openpulse-evidence-private/main-reconcile-20261108/tree/__tests__/fixtures/person-identities/baseline-bindings/v1.json')


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


class SingleBaselineBindingArgument(argparse.Action):
    def __call__(self, parser, namespace, value, option_string=None):
        if getattr(namespace, self.dest, None) is not None:
            parser.error('ONE_EXPLICIT_BASELINE_BINDING_REQUIRED')
        setattr(namespace, self.dest, value)


def add_baseline_binding_argument(parser):
    parser.add_argument('--baseline-binding', required=True, action=SingleBaselineBindingArgument)


def validate_shape(value, schema, path):
    if schema['type'] == 'object':
        require(isinstance(value, dict), 'BINDING_OBJECT_REQUIRED:' + path)
        for name in schema['required']:
            require(name in value, 'BINDING_FIELD_REQUIRED:' + path + '.' + name)
        for name, item in value.items():
            require(name in schema['properties'], 'BINDING_FIELD_UNKNOWN:' + path + '.' + name)
            validate_shape(item, schema['properties'][name], path + '.' + name)
    elif schema['type'] == 'integer':
        require(type(value) is int, 'BINDING_INTEGER_REQUIRED:' + path)
    else:
        require(isinstance(value, str) and len(value) >= schema['minLength'], 'BINDING_STRING_REQUIRED:' + path)
        if 'pattern' in schema:
            require(re.search(schema['pattern'], value) is not None, 'BINDING_FORMAT_INVALID:' + path)
    if 'const' in schema:
        require(value == schema['const'], 'BINDING_CONSTANT_CHANGED:' + path)
    if 'enum' in schema:
        require(value in schema['enum'], 'BINDING_VERSION_INVALID:' + path)


def parse_utc(value):
    require(isinstance(value, str) and re.fullmatch(
        r'\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|\+00:00)', value) is not None,
        'BINDING_UTC_REQUIRED')
    return datetime.datetime.fromisoformat(value.replace('Z', '+00:00'))


def validate_baseline_binding(value):
    validate_shape(value, json.loads(SCHEMA_PATH.read_text()), 'binding')
    freeze = parse_utc(value['frozen']['freezeReceipt']['capturedAtUtc'])
    freshness = value['freshness']
    deadline = parse_utc(freshness['deadlineUtc'])
    require(deadline >= freeze, 'BINDING_DEADLINE_BEFORE_FREEZE')
    datetime.datetime.fromisoformat(value['frozen']['dumpHeaderTimestamp'])
    for mode in ['head', 'candidate']:
        reservation = freshness['minimumSequenceSeconds'][mode] + freshness['minimumMarginSeconds']
        require(parse_utc(freshness['latestSafeStartUtc'][mode]) == deadline - datetime.timedelta(seconds=reservation),
                'BINDING_LATEST_SAFE_START_INCONSISTENT:' + mode)
    for name in ['dump', 'records', 'outputs', 'freezeReceipt']:
        require(value['frozen'][name]['path'].startswith(value['frozen']['root'] + '/'),
                'BINDING_FROZEN_PATH_OUTSIDE_ROOT')
    raw = REFERENCE_PATH.read_bytes()
    require(hashlib.sha256(raw).hexdigest() == '01da39c90557ea3beb89fbc1fbd4f6622170158731237ec8ff2637d54cd08e14', 'V1_REFERENCE_HASH_MISMATCH')
    reference = json.loads(raw)
    for name in ['v1Manifest', 'v1CoverageManifest', 'v1Versions']:
        require(value['sqlCoverage'][name] == reference['sqlCoverage'][name], 'BINDING_V1_REFERENCE_CHANGED:' + name)
    if value['baselineVersion'] == 'v1':
        require(value == reference, 'BINDING_V1_VALUES_CHANGED')
    return value


def load_baseline_binding(path):
    require(isinstance(path, (str, Path)) and Path(path).is_absolute(), 'EXPLICIT_ABSOLUTE_BASELINE_BINDING_REQUIRED')
    return validate_baseline_binding(json.loads(Path(path).read_text()))
