#!/usr/bin/env bash
set -euo pipefail
set +x
umask 077
mode=${1:-plan}
[[ $# -le 1 && ($mode == plan || $mode == apply) ]] || exit 2
dir=$(cd -- "$(dirname -- "$0")" && pwd)
# Keep bearer material out of command arguments, temporary files and output.
python3 - "$mode" "$dir/kc-v1.json" <<'PY'
import json, subprocess, sys, urllib.request, urllib.error
from pathlib import Path

mode, path = sys.argv[1:]
schema = json.loads(Path(path).read_text())
if schema['name'] != 'kc-v1':
    sys.exit('Unexpected index')
token = subprocess.run(['az','account','get-access-token','--resource','https://search.azure.com',
                        '--query','accessToken','-o','tsv'],capture_output=True,text=True)
if token.returncode or not token.stdout.strip():
    sys.exit('Search token unavailable')

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None

def request(resource, body=None):
    url = 'https://srch-openpulse-prod.search.windows.net/'+resource+'?api-version=2026-04-01'
    headers = {'Authorization':'Bearer '+token.stdout.strip(), 'Content-Type':'application/json'}
    if body:
        headers['If-None-Match'] = '*'
    req = urllib.request.Request(url, data=json.dumps(body).encode() if body else None,
                                 headers=headers, method='PUT' if body else 'GET')
    try:
        with urllib.request.build_opener(NoRedirect).open(req,timeout=30) as response:
            return json.loads(response.read() or b'{}')
    except urllib.error.HTTPError as e:
        if e.code == 404 and not body:
            return None
        sys.exit(f'{resource} HTTP {e.code}')
    except Exception:
        sys.exit('Search request failed')

def matches(expected, actual):
    if isinstance(expected, dict):
        return isinstance(actual,dict) and all(matches(v,actual.get(k)) for k,v in expected.items())
    if isinstance(expected,list) and expected and isinstance(expected[0],dict) and 'name' in expected[0]:
        return isinstance(actual,list) and len(expected)==len(actual) and all(
            any(matches(item,other) for other in actual) for item in expected)
    return expected == actual

resources = [('indexes/kc-v1',schema), ('aliases/knowledge',{'name':'knowledge','indexes':['kc-v1']})]
missing = []
for key, expected in resources:
    current = request(key)
    if current is None:
        print(key, 'missing')
        missing.append((key,expected))
    elif not matches(expected,current):
        sys.exit(key+' differs. Review separately. No replacement or alias move.')
    else:
        print(key,'matches')
if mode=='apply':
    for key, expected in missing:
        print('Type yes to create '+key,flush=True)
        with open('/dev/tty') as tty:
            if tty.readline().strip()!='yes':
                sys.exit('Cancelled')
        request(key,expected)
        if not matches(expected,request(key)):
            sys.exit(key+' verification failed')
        print(key,'verified')
PY
