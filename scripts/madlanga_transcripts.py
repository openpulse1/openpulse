"""One reviewed hearing day per package. No publication or model clients."""
import argparse
import csv
from datetime import date
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import runpy
import subprocess
import sys
import unicodedata
from urllib.parse import quote, urlsplit
from urllib.robotparser import RobotFileParser

HERE = Path(__file__).resolve().parent
OFFICIAL = runpy.run_path(str(HERE / 'prepare-official-chunk-inventory.py'))
SITE = 'https://criminaljusticecommission.org.za'
CATALOGUE = 'https://kygcssfahsvxmdvynbge.supabase.co'
PUBLISHER = 'Madlanga Commission'
LIMIT = 32 << 20
HELD = {
    '130bf78e2b4ebdda38091ba61cf2483f8d3f8f7a1c61ea04145785e8e9e6214d',
    '13bcb635e871a19da2fe437a9cf202b4c371d35647d527698b56dffe40fddf2e',
    '30a9aae1ff20160eea0ce4b23371f13e3674f5f3149bbcb57bc996152da37da2',
}
RESTRICTED = re.compile(
    r'in[\s‐‑–—-]*camera|closed\s+(?:proceedings|session|hearing)|redact|confidential|'
    r'non[ -]?publication|protected\s+witness|witness\s+[A-Z]\b|anonymi[sz]|identity withheld|'
    r'not for (?:publication|distribution)|sealed evidence|\[utterance removed\]', re.I)
PRIVATE = re.compile(r'(?<!\w)(?:[\dXx*•][\s./()‐‑–—-]*){12}[\dXx*•](?!\w)')
SPEAKER = re.compile(r"^([A-Z][A-Z .’'\-]{1,65}):\s*(.*)$")
HEADER = re.compile(r'^(?:PROCEEDINGS ON )?(\d{1,2} [A-Z]+ \d{4})(?:\s*[-–—]\s*DAY\s*(\d+))?$', re.I)


def require(ok, code):
    if not ok:
        raise ValueError(code)


def digest(data):
    return sha256(data).hexdigest()


def check_text(text):
    cleaned = OFFICIAL['detector_text'](unicodedata.normalize('NFKC', text))
    require(not PRIVATE.search(cleaned) and not OFFICIAL['privacy_hits'](cleaned), 'PERSONAL_DATA_HOLD')
    require(not RESTRICTED.search(cleaned), 'RESTRICTION_HOLD')


def check_headers(headers):
    for key, value in headers.items():
        if key.lower() == 'x-robots-tag':
            require(value.strip().lower() in ('all', 'index', 'index, follow'), 'INDEXING_HOLD')


def checked_spec(spec):
    require(set(spec) - {'cover_sha256'} == {'date', 'day', 'witness', 'sha256', 'clearance_sha256', 'public_reviewed'}, 'SPEC')
    require(spec['public_reviewed'] is True and type(spec['day']) is int and 1 <= spec['day'] <= 9999, 'REVIEW')
    require(date.fromisoformat(spec['date']).isoformat() == spec['date'], 'DAY')
    for field in ('sha256', 'clearance_sha256'):
        require(re.fullmatch('[a-f0-9]{64}', spec[field]), 'PIN')
    require(spec['sha256'] not in HELD, 'INDEXING_HOLD')
    require(re.fullmatch(r"[A-Z][A-Z .’'\-]{1,65}", spec['witness']), 'WITNESS')
    check_text(spec['witness'])
    return SITE + '/hearings/' + spec['date'].replace('-', '/')


def fetch(spec):
    """Follow the public listing only. Ephemeral bearer links never enter artifacts."""
    import requests
    day_url = checked_spec(spec)
    rules = {}
    for host in (SITE, CATALOGUE):
        r = requests.get(host + '/robots.txt', allow_redirects=False, timeout=20)
        require(r.status_code in (200, 404) and len(r.content) < 512000, 'ROBOTS_HOLD')
        policy = RobotFileParser()
        policy.parse(r.text.splitlines() if r.status_code == 200 else [])
        require(not re.search(r'(?im)^\s*(?:content-signal|crawl-delay)\s*:', r.text), 'ROBOTS_REVIEW')
        rules[host] = policy

    def read(host, path, *, key=None, sign=False, pdf=False):
        require(path.startswith('/') and not path.startswith('//') and '..' not in path, 'PATH')
        url = host + path
        require(rules[host].can_fetch('OpenPulse', url), 'ROBOTS_HOLD')
        headers = {'User-Agent': 'OpenPulse'}
        if key:
            require(host == CATALOGUE, 'HOST')
            headers['apikey'] = key
        with requests.request('POST' if sign else 'GET', url, headers=headers, stream=True,
                              json={'expiresIn': 3600} if sign else None, allow_redirects=False, timeout=30) as r:
            require(r.status_code == 200, 'FETCH_HOLD')
            check_headers(r.headers)
            if pdf:
                require(r.headers.get('Content-Type', '').split(';')[0] == 'application/pdf', 'NOT_PDF')
            data = bytearray()
            for part in r.iter_content(65536):
                data.extend(part)
                require(len(data) <= (LIMIT if pdf else 4 << 20), 'TOO_LARGE')
            return bytes(data)

    html = read(SITE, '/hearings').decode()
    require(not re.search(r'<meta[^>]*(?:noindex|nofollow|noai|none\b)', html, re.I), 'INDEXING_HOLD')
    bundle, = re.findall(r'src="(/assets/index-[a-zA-Z0-9_-]+\.js)"', html)
    js = read(SITE, bundle).decode()
    require(CATALOGUE in js, 'CATALOGUE_CHANGED')
    key, = set(re.findall(r'sb_publishable_[a-zA-Z0-9_-]+', js))

    def listing(path):
        return json.loads(read(CATALOGUE, '/rest/v1/' + path, key=key))

    visibility, = listing('hearings_visibility?select=start_date,end_date&id=eq.1')
    require((visibility['start_date'] or '') <= spec['date'] <= (visibility['end_date'] or '9999-12-31'), 'HIDDEN')
    hearing, = listing('hearings?select=id,day_number,is_published&hearing_date=eq.' + spec['date'])
    require(hearing['is_published'] is True and hearing['day_number'] == spec['day']
            and re.fullmatch('[a-f0-9-]{36}', hearing['id']), 'DAY_DRIFT')
    read(SITE, urlsplit(day_url).path)
    item, = listing('hearing_media?select=file_path,external_url&kind=eq.transcript&hearing_id=eq.' + hearing['id'])
    path = item['file_path']
    require(not item['external_url'] and path.lower().endswith('.pdf') and not RESTRICTED.search(path), 'FILE_HOLD')
    path = '/object/sign/hearing-media/' + quote(path, safe='/')
    signed = json.loads(read(CATALOGUE, '/storage/v1' + path, key=key, sign=True))['signedURL']
    require(signed.startswith(path + '?'), 'SIGNING_HOLD')
    return read(CATALOGUE, '/storage/v1' + signed, pdf=True)


def turns(pages, spec):
    """Split at speaker changes and physical pages. A continuation keeps its turn."""
    speaker, turn = None, 0
    expected = date.fromisoformat(spec['date']).strftime('%d %B %Y').lstrip('0').upper()
    for number, page in enumerate(pages, 1):
        if number == 1 and 'cover_sha256' in spec:
            require(digest(page.encode()) == spec['cover_sha256'], 'COVER_DRIFT')
            continue
        body = []
        for raw in page.splitlines():
            line = ' '.join(raw.split())
            if not line or re.fullmatch(r'(?:Page )?\d{1,4}', line, re.I):
                continue
            head = HEADER.fullmatch(line)
            if head:
                require(head[1].upper().lstrip('0') == expected and
                        (not head[2] or int(head[2]) == spec['day']), 'HEADER_DRIFT')
                continue
            line = re.sub(r'^\s*(?:5|10|15|20|25|30)\s{2,}', '', raw)
            line = ' '.join(line.split())
            tag = SPEAKER.fullmatch(line)
            if tag:
                if body:
                    yield number, turn, speaker, ' '.join(body)
                speaker, words = tag.groups()
                require(re.match(r'^(?:CHAIRPERSON|JUSTICE|ADV|MR|MS|MRS|DR|LT|GEN|MINISTER|COMMISSIONER|BRIG|COL|PROF|WITNESS)\b', speaker),
                        'UNKNOWN_SPEAKER')
                turn += 1
                body = [words] if words else []
            else:
                require(not re.match(r'^[^:]{1,55}:', line), 'UNCERTAIN_SPEAKER')
                require(speaker, 'UNATTRIBUTED_TEXT')
                body.append(line)
        if body:
            yield number, turn, speaker, ' '.join(body)


def fragments(body, header):
    words = []
    for word in body.split():
        if words and (len(words) + len(header.split()) >= 400 or len(header + ' '.join(words + [word])) > 4000):
            yield ' '.join(words)
            words = []
        require(len(header + word) <= 4000, 'TOKEN_TOO_LONG')
        words.append(word)
    if words:
        yield ' '.join(words)


def records(spec, pages):
    url = checked_spec(spec)
    check_text('\n'.join(pages))
    require(1 <= len(pages) <= 500 and all(p.strip() for p in pages), 'PAGE_HOLD')
    require(any((m := HEADER.fullmatch(' '.join(line.split()))) and m[2] for page in pages[int('cover_sha256' in spec):] for line in page.splitlines()), 'NO_DAY_HEADER')
    sid = 'MADLANGA-HEARING-' + spec['date']
    chunks = []
    seen = False
    for page, turn, speaker, body in turns(pages, spec):
        seen |= speaker == spec['witness']
        header = (f"Madlanga Commission | Day {spec['day']} | {spec['date']} | Hearing witness: {spec['witness']} | "
                  f"Physical page {page} | Turn {turn}\n{speaker}: ")
        for part, fragment in enumerate(fragments(body, header), 1):
            text = header + fragment
            check_text(text)
            chunks.append(dict(schema_version='document_record_chunks_v1', chunk_id=f'{sid}-{len(chunks)+1}',
                source_id=sid, source_sha256=spec['sha256'], text=text, text_sha256=digest(text.encode()),
                page_start=page, page_end=page, word_count=len(text.split()), char_count=len(text),
                review_approval='pending', retrieval_eligibility='blocked',
                hearing=dict(day=spec['day'], date=spec['date'], witness=spec['witness'], speaker=speaker,
                             turn=turn, part=part, url=url),
                units=[dict(start_char=len(header), end_char=len(text), text_sha256=digest(fragment.encode()))]))
    require(seen and chunks, 'WITNESS_MISMATCH')
    return chunks


def package(spec, data, root=None):
    import contextlib
    import io
    url = checked_spec(spec)
    require(len(data) <= LIMIT and data.startswith(b'%PDF-') and digest(data) == spec['sha256'], 'SOURCE_DRIFT')
    result = subprocess.run(['pdftotext', '-layout', '-', '-'], input=data,
                            capture_output=True, check=True, timeout=45)
    require(not result.stderr and len(result.stdout) <= LIMIT, 'PDF_HOLD')
    pages = result.stdout.decode().rstrip('\f').split('\f')
    rows = records(spec, pages)
    summary = dict(pages=len(pages), chunks=len(rows), sha256=spec['sha256'])
    if root is None:
        return summary
    root = root.resolve()
    pin = digest(json.dumps(spec, sort_keys=True).encode())
    receipt = root / 'receipt.json'

    def hashes():
        return {str(p.relative_to(root)): digest(p.read_bytes()) for p in root.rglob('*')
                if p.is_file() and p != receipt}

    raw = ''.join(json.dumps(row, ensure_ascii=False) + '\n' for row in rows).encode()
    if root.exists():
        prior = json.loads(receipt.read_text())
        files = hashes()
        require(prior == dict(spec=pin, files=files) and files['chunks.jsonl'] == digest(raw)
                and files['source.pdf'] == spec['sha256'], 'PACKAGE_DRIFT')
        return dict(summary, release_sha256=files['release/release.json'])
    root.mkdir(mode=0o700)

    def save(name, content):
        path = root / name
        payload = content if isinstance(content, bytes) else json.dumps(content).encode()
        path.write_bytes(payload)
        return dict(path=str(path), sha256=digest(payload))

    sid = rows[0]['source_id']
    title = f"{PUBLISHER} hearing day {spec['day']} ({spec['date']})"
    meta = dict(source_id=sid, title=title, publisher=PUBLISHER, document_class='hearing_transcript',
                source_url=url, source=dict(spec, parser_version='turn_v1'))
    register = root / 'register.csv'
    with (HERE.parent / 'docs/phase-3/canonical-source-register.csv').open() as template, register.open('w', newline='') as out:
        writer = csv.DictWriter(out, next(csv.reader(template)))
        writer.writeheader()
        writer.writerow(dict(source_id=sid, source_title=title, publisher=PUBLISHER, domain='commissions',
                             official_index_url=SITE + '/hearings', source_url=url, document_class='hearing_transcript',
                             ingestion_source_sha256=spec['sha256'], evidence_state='official_record',
                             source_authority='primary_official', factual_reliability='authoritative_record',
                             storage_mode='canonical_chunks', ingestion_disposition='new_ingest',
                             review_approval='pending', retrieval_eligibility='blocked', pages=len(pages)))
    doc = dict(source_id=sid, title=title, source=dict(save('source.pdf', data), pages=len(pages)),
               chunks=save('chunks.jsonl', raw), chunk_count=len(rows))
    batch = dict(manifest=save('batch.json', dict(sources=[meta])), sources=[doc])
    inventory = save('inventory.json', dict(existing_batches=[], new_batches=[batch], source_identity_count=1,
                     total_chunks=len(rows), coverage_limits='Page furniture excluded' +
                     (' and reviewed cover omitted' if 'cover_sha256' in spec else '')))
    with contextlib.redirect_stdout(io.StringIO()):
        runpy.run_path(str(HERE / 'prepare-document-release.py'))['prepare'](
            Path(inventory['path']), inventory['sha256'], register, root / 'release')
    files = hashes()
    receipt.write_text(json.dumps(dict(spec=pin, files=files), sort_keys=True))
    return dict(summary, release_sha256=files['release/release.json'])


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    parser.add_argument('--spec', type=Path, required=True)
    parser.add_argument('--spec-sha256', required=True)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument('--pdf', type=Path)
    source.add_argument('--fetch', action='store_true')
    parser.add_argument('--prepare', type=Path, help='Create a private candidate directory')
    args = parser.parse_args()
    raw = args.spec.read_bytes()
    require(digest(raw) == args.spec_sha256, 'SPEC_DRIFT')
    spec = json.loads(raw)
    checked_spec(spec)
    if args.prepare:
        require(input('Type yes to prepare local candidates only: ') == 'yes', 'CANCELLED')
    if args.pdf:
        require(args.pdf.stat().st_size <= LIMIT, 'TOO_LARGE')
    print(json.dumps(package(spec, fetch(spec) if args.fetch else args.pdf.read_bytes(), args.prepare)))


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        # Transport errors may include a signed URL.
        sys.exit(str(exc) if type(exc) is ValueError and re.fullmatch('[A-Z_]+', str(exc)) else 'TRANSCRIPT_HOLD')
