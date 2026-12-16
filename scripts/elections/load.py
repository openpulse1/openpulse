"""Validate privately, then commit exactly one election per transaction."""
import argparse
import csv
import io
import json
import os
import re
import subprocess
import sys
from pathlib import Path
from urllib.parse import urlsplit, parse_qs

from iec import Refusal, by_elections, municipal, national, validate, digest, check, DATES, NATIONAL_DATES


def connection():
    url = urlsplit(os.environ['ELECTION_DATABASE_URL'])
    hosts = parse_qs(url.query).get('host', [])
    check(url.scheme in ('postgresql','postgres') and not url.hostname and not url.password
          and re.fullmatch('[a-zA-Z0-9_]+', url.username or '')
          and len(hosts)==1 and re.fullmatch('/[a-zA-Z0-9_./-]+', hosts[0])
          and re.fullmatch('/[a-zA-Z0-9_]+',url.path),
          'local Unix socket required')
    return dict(PGHOST=hosts[0], PGUSER=url.username, PGDATABASE=url.path[1:], PGPORT='5432',
                PGPASSFILE='/dev/null', PGCLIENTENCODING='UTF8', LC_ALL='C.UTF-8')


def apply(batch):
    check(batch['contests'] or batch['events'], 'empty batch')
    for contest in batch['contests']:
        validate(contest)
    data = dict(batch, hash=digest(json.dumps(batch, sort_keys=True, separators=(',', ':')).encode()))
    buf = io.StringIO()
    csv.writer(buf, lineterminator='\n').writerow([json.dumps(data, ensure_ascii=False)])
    sql = Path(__file__).with_name('apply.sql').read_text().replace('-- BATCH\n', buf.getvalue())
    result = subprocess.run(['/usr/bin/psql','-XqAtw','-v','ON_ERROR_STOP=1'], env=connection(),
                            input=sql, text=True, capture_output=True, timeout=240)
    check(result.returncode == 0, 'database refused election')
    return json.loads(result.stdout)


def main():
    cli = argparse.ArgumentParser()
    cli.add_argument('mode', choices=['plan','apply'])
    cli.add_argument('election', choices=['by-elections']+[f'municipal-{y}' for y in DATES]
                     +[f'national-{y}' for y in NATIONAL_DATES])
    cli.add_argument('--root', type=Path, default=Path.home()/'openpulse-acquisition')
    cli.add_argument('--receipt', type=Path, required=True)
    args = cli.parse_args()
    if args.mode == 'apply':
        connection()
        check(input('Type yes to apply each election as its own transaction: ') == 'yes', 'confirmation')
    with args.receipt.open('x', encoding='utf8') as log:
        try:
            process(args, log)
        except Exception as exc:
            print(json.dumps(dict(election=args.election, status='refused',
                                  reason=str(exc) if isinstance(exc, Refusal) else type(exc).__name__)), file=log)
            raise


def process(args, log):
    if args.election == 'by-elections':
        batches = by_elections(args.root/'2026-10-06-by-elections'/'parsed-structured')
    else:
        name = args.election.removeprefix('municipal-') if args.election=='municipal-2026' else args.election
        root = args.root/('2026-12-09-iec-results-'+name)/'raw'
        parse = national if name.startswith('national') else municipal
        batches = [parse(root, int(name[-4:]))]
    for b in batches:
        result = dict(id=b['id'], date=b['date'], contests=len(b['contests']), events=len(b['events']),
                      rows=sum(len(c['results']) for c in b['contests']), mode=args.mode)
        if args.mode == 'apply':
            result.update(apply(b))
        print(json.dumps(result), file=log, flush=True)
        print(result['id'],result['contests'],result['rows'],len(result['unlinked']) if 'unlinked' in result else 'links unchecked',flush=True)


if __name__ == '__main__':
    os.umask(0o077)
    try:
        main()
    except Exception as error:
        reason = str(error) if isinstance(error, Refusal) else type(error).__name__
        print('Election batch refused:',reason,file=sys.stderr)
        sys.exit(1)
