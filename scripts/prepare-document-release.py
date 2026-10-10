"""Package a frozen chunk inventory without modifying its candidates or approval gates."""
import argparse
import csv
import hashlib
import json
import pathlib
import shutil


def digest(path):
    h = hashlib.sha256()
    with pathlib.Path(path).open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            h.update(block)
    return h.hexdigest()


def identity(sid):
    import re
    if re.fullmatch(r'STAT-QLFS-2026Q2-\d{2}', sid):
        return 'STAT-QLFS-2026Q2'
    match = re.match(r'^(KB-\d{3}|SRC-\d{3})(?:-|$)', sid)
    return match[1] if match else sid


def prepare(inventory, expected, register, output, url_evidence=(), refresh=False):
    assert digest(inventory) == expected, 'INVENTORY_HASH_MISMATCH'
    if refresh:
        prior = json.loads((output / 'release.json').read_text())
        assert prior['inventory']['sha256'] == expected and prior['register']['sha256'] == digest(register)
    output.mkdir(parents=True, exist_ok=refresh)
    (output / 'artifacts').mkdir(exist_ok=refresh)
    artifacts = {}
    urls = {}
    for evidence_path in url_evidence:
        evidence = json.loads(evidence_path.read_text())
        assert evidence.get('ok') is True and evidence.get('http_status') == 200
        urls[evidence['sha256']] = (evidence['final_url'], evidence_path)

    def add(path, sha=None):
        path = str(path)
        if path in artifacts:
            assert sha is None or artifacts[path]['sha256'] == sha
            return {'path': path, 'sha256': artifacts[path]['sha256']}
        actual = digest(path)
        assert sha is None or actual == sha, ('ARTIFACT_DRIFT', path)
        relative = 'artifacts/' + actual + pathlib.Path(path).suffix
        target = output / relative
        if not target.exists():
            shutil.copyfile(path, target)
        assert digest(target) == actual
        artifacts[path] = {'path': relative, 'sha256': actual}
        return {'path': path, 'sha256': actual}

    def references(value):
        if isinstance(value, list):
            for item in value:
                references(item)
        elif isinstance(value, dict):
            if isinstance(value.get('path'), str) and pathlib.Path(value['path']).is_absolute() and 'sha256' in value:
                add(value['path'], value['sha256'])
            for key, item in value.items():
                if key.endswith('_path') and isinstance(item, str) and pathlib.Path(item).is_absolute():
                    h = value.get(key[:-5] + '_sha256')
                    if h:
                        add(item, h)
                elif isinstance(item, (dict, list)):
                    references(item)

    manifest = json.loads(inventory.read_text())
    inventory_ref = add(inventory, expected)
    register_ref = add(register)
    rows = {r['source_id']: r for r in csv.DictReader(register.open())}
    documents = []
    for old, batches in [(True, manifest['existing_batches']), (False, manifest['new_batches'])]:
        for batch in batches:
            bp = pathlib.Path(batch['manifest']['path'])
            add(bp, batch['manifest']['sha256'])
            bm = json.loads(bp.read_text())
            metadata = {d['source_id']: d for d in bm.get('documents', bm.get('sources', []))}
            if bm.get('source_id'):
                metadata[bm['source_id']] = bm
            for d in batch['documents' if old else 'sources']:
                sid = d['source_id']
                meta = metadata[sid]
                base = rows.get(identity(sid), {})
                src = d['source']
                add(src['path'], src['sha256'])
                add(d['chunks']['path'], d['chunks']['sha256'])
                source_meta = meta.get('source', {})
                url = meta.get('source_url') or src.get('url') or source_meta.get('url') or base.get('source_url') or None
                url_binding = None
                if not url and src['sha256'] in urls:
                    url, evidence_path = urls[src['sha256']]
                    url_binding = add(evidence_path)
                publisher = meta.get('publisher') or source_meta.get('publisher') or base.get('publisher')
                title = d.get('title') or meta.get('title') or source_meta.get('title') or base.get('source_title')
                cls = meta.get('document_class') or source_meta.get('document_class') or base.get('document_class')
                if sid.startswith('LGE2026-'):
                    publisher = publisher or 'Electoral Commission of South Africa'
                    title = title or pathlib.Path(src['path']).stem
                    cls = cls or 'election_result'
                if sid.startswith('PROVISIONAL-IEC-FUNDING-'):
                    publisher = publisher or 'Electoral Commission of South Africa'
                    title = title or sid.replace('PROVISIONAL-IEC-FUNDING-', 'IEC party funding ')
                    cls = cls or 'party_funding_disclosure'
                assert title and publisher and cls, ('MISSING_METADATA', sid)
                date = meta.get('publication_date') or base.get('publication_date') or None
                # A year or fiscal label is not a precise publication date.
                if date and (len(date) != 10 or date[4] != '-' or date[7] != '-'):
                    date = None
                if old and meta.get('derivative') and bm.get('kb_repaired_root'):
                    derivative = meta['derivative']
                    dp = pathlib.Path(bm['kb_repaired_root']) / derivative['path']
                    if dp.exists():
                        add(dp, derivative['sha256'])
                references(meta)
                cp = pathlib.Path(d['chunks']['path'])
                if not old:
                    with cp.open() as stream:
                        for line in stream:
                            references(json.loads(line).get('units', []))
                documents.append({
                    'source_id': sid, 'identity': identity(sid), 'title': title, 'publisher': publisher,
                    'source_url': url, 'publication_date': date, 'document_class': cls,
                    'source': {k: src[k] for k in ['path', 'sha256', 'pages']}, 'chunks': d['chunks'],
                    'chunk_count': d['chunk_count'], 'format': 'legacy_json' if old else 'document_record_chunks_v1',
                    'metadata': {'register_row': base, 'selected_batch': str(bp), 'selected_batch_sha256': batch['manifest']['sha256'],
                                 'source_metadata': source_meta, 'source_url_evidence': url_binding},
                    'omissions': d.get('declared_omissions', []) + ([] if old else [{'note': manifest['coverage_limits']}]),
                })
    result = {'schema_version': 'document_chunk_release_v1', 'inventory': inventory_ref, 'register': register_ref,
              'artifacts': artifacts, 'documents': documents, 'registered_source_ids': sorted(rows),
              'source_count': manifest['source_identity_count'], 'chunk_count': manifest['total_chunks'],
              'publication_approval': 'pending_separate_exact_release_receipt',
              'scope': 'Portable selected source/chunk artifacts and directly referenced evidence; no approval or production changes.'}
    rp = output / 'release.json'
    rp.write_text(json.dumps(result, ensure_ascii=False, indent=2) + '\n')
    print(json.dumps({'release': str(rp), 'sha256': digest(rp), 'artifacts': len(artifacts),
                      'sources': result['source_count'], 'chunks': result['chunk_count'],
                      'missing_source_urls': [d['source_id'] for d in documents if not d['source_url']]}))


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--inventory', type=pathlib.Path, required=True)
    parser.add_argument('--sha256', required=True)
    parser.add_argument('--register', type=pathlib.Path, required=True)
    parser.add_argument('--output', type=pathlib.Path, required=True)
    parser.add_argument('--url-evidence', type=pathlib.Path, action='append', default=[])
    parser.add_argument('--refresh', action='store_true')
    args = parser.parse_args()
    prepare(args.inventory, args.sha256, args.register, args.output, args.url_evidence, args.refresh)
