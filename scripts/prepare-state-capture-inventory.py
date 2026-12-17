"""Build a private, offline inventory from the seven reviewed government volumes."""
import argparse
import csv
import json
from pathlib import Path
import re
import runpy
import subprocess

HERE = Path(__file__).resolve().parent
COMMON = runpy.run_path(str(HERE / 'prepare-official-chunk-inventory.py'))
require, digest, compact, write = (COMMON[k] for k in ('require', 'hash_bytes', 'compact', 'write_json'))
PUBLISHER = 'Judicial Commission of Inquiry into State Capture'
VOLUMES = [(4, 'III'), (5, 'I'), (5, 'II'), (6, 'I'), (6, 'II'), (6, 'III'), (6, 'IV')]
MARKER = re.compile(r'^=== page ([1-9][0-9]*) ===[ \t]*\r?$', re.M)
SPACED = re.compile(r'(?<!\d)\d(?:[ .()/‐‑–—-]*\d){12}(?!\d)')
WRAPPED = re.compile(r'(?<!\w)\d(?:[\s.()/‐‑–—-]*\d){12}(?!\w)')
LONG = re.compile(r'\d{13,}')


def reviewed_pages(text, count):
    parts = MARKER.split(text)
    require(not parts[0].strip() and len(parts) == 2 * count + 1, 'PAGE_COUNT')
    pages = []
    for i in range(count):
        body = parts[2*i+2].strip('\r\n')
        require(int(parts[2*i+1]) == i + 1 and '=== page ' not in body, 'PAGE_ORDER')
        pages.append({'physical_page': i+1, 'text': body})
    return pages


def clean(text):
    # OCR can leave an isolated at sign. Remove complete addresses first.
    text = COMMON['detector_text'](text)
    text, addresses = COMMON['EMAIL'].subn('[redacted email]', text)
    orphan = text.count('@')
    text = text.replace('@', '[redacted contact]')
    text, extra = SPACED.subn('[redacted id_number]', text)
    text, longer = LONG.subn('[redacted id_number]', text)
    text, counts = COMMON['sanitize'](text)
    # OCR can wrap a number across lines or join adjacent numeric columns.
    text, wrapped = WRAPPED.subn('[redacted id_number]', text)
    counts['id_number'] += wrapped
    counts['email'] += addresses
    counts['id_number'] += extra + longer
    counts['contact_marker'] = orphan
    return text, counts


def checksums(path):
    rows = [line.split(None, 1) for line in path.read_text().splitlines()]
    hashes = {name: sha for sha, name in rows}
    require(len(rows) == len(hashes), 'DUPLICATE_CHECKSUM')
    return hashes


def physical(pdf):
    code = """import {readFileSync} from 'node:fs';
      import {extractPhysicalPages} from './lib/official-documents/paged-pdf';
      extractPhysicalPages(readFileSync(process.argv[1]),Date.now()+15000)
        .then(r=>process.stdout.write(JSON.stringify(r))).catch(()=>process.exit(1));"""
    result = subprocess.run(['node_modules/.bin/tsx', '-e', code, str(pdf)], cwd=HERE.parent,
                            capture_output=True, timeout=40)
    require(result.returncode == 0, 'PDFJS_FAILED')
    data = json.loads(result.stdout)
    require(COMMON['PHYSICAL_VERSION'].fullmatch(data['parser_version']), 'PDFJS_VERSION')
    return data['pages'], data['parser_version']


def build(root, output):
    pdfs, texts = checksums(root/'SHA256SUMS'), checksums(root/'text/SHA256SUMS')
    with (root/'SOURCES.tsv').open() as f:
        urls = list(csv.DictReader(f, delimiter='\t'))
    sources = {r['file']: r['source_url'] for r in urls}
    require(len(urls) == len(sources) == len(set(sources.values())) == len(pdfs) == 7 and len(texts) == 6, 'SOURCE_COUNT')
    output.mkdir(parents=True, exist_ok=False)
    (output/'chunks').mkdir()
    rows, entries, metadata, audit = [], [], [], []
    for part, vol in VOLUMES:
        sid = f'SC-2022-P{part}-VOL-{vol}'
        filename = f'2022_Zondo_Commission_Final_Report_Part{part}_Vol_{vol}.pdf'
        pdf = root/'downloads'/filename
        url = sources[filename]
        roman = {4: 'iv', 5: 'v', 6: 'vi'}[part]
        require(re.fullmatch(r'https://www\.gov\.za/sites/default/files/gcis_document/[0-9]+/(?:electronic-)?'
                             rf'state-capture-commission-report-part-{roman}-vol-{vol.lower()}\.pdf', url), 'VOLUME_URL')
        raw = digest(pdf.read_bytes())
        require(raw == pdfs[filename], 'PDF_DRIFT')
        info = subprocess.run(['pdfinfo', str(pdf)], capture_output=True, check=True, env={'LC_ALL':'C'}).stdout
        count = int(re.search(rb'^Pages:\s+(\d+)$', info, re.M)[1])
        require(0 < count <= 500, 'PAGE_LIMIT')
        if part == 4:
            pages, parser = physical(pdf)
        else:
            ocr = root/'text'/pdf.with_suffix('.txt').name
            require(digest(ocr.read_bytes()) == texts[ocr.name], 'OCR_DRIFT')
            pages, parser = reviewed_pages(ocr.read_text(), count), COMMON['OCR_VERSION']
        require([p['physical_page'] for p in pages] == list(range(1,count+1)), 'PHYSICAL_PAGE_DRIFT')
        chunks, omissions, redactions, chars, _ = COMMON['chunk_pages'](pages, sid, raw, sanitizer=clean)
        require(0 < len(chunks) <= 500, 'UNIT_LIMIT')
        cp = output/'chunks'/(sid+'.jsonl')
        cp.write_bytes(''.join(compact(c)+'\n' for c in chunks).encode())
        sha = digest(cp.read_bytes())
        title = f'Zondo Commission Final Report Part {part} Vol {vol} (2022)'
        notes = 'Official government PDF. Physical PDF page citations.'
        if (part, vol) == (6, 'IV'):
            notes += ' This version predates the court-ordered correction. Keep separate from the corrected version.'
        row = dict(source_id=sid, source_title=title, domain='commissions', publisher='judicial_commission',
                   official_index_url='https://www.gov.za/', source_url=url, local_path=str(pdf.relative_to(root.parent)),
                   ingestion_source_sha256=sha, ingestion_source_path=str(cp.relative_to(output.parent.parent)),
                   ingestion_source_root='repaired', document_class='commission_report', evidence_state='official_record',
                   source_authority='primary_official', factual_reliability='authoritative_record', version=parser,
                   cadence='once', acquisition_method='official_archive', storage_mode='canonical_chunks', priority='P2',
                   current_production_state='unknown', ingestion_disposition='new_ingest', extraction_status='ready_for_review',
                   review_approval='pending', ocr_status='passed' if part != 4 else 'not_required',
                   retrieval_eligibility='blocked', pages=count, extracted_chars=chars, chars_per_page=f'{chars/count:.1f}',
                   observed_chunks_pmg=len(chunks), chunking_version_proposed=COMMON['RECORD_VERSION'],
                   last_checked='2026-12-17', notes=notes)
        rows.append(row)
        entries.append(dict(source_id=sid,title=title,source=dict(path=str(pdf),sha256=raw,pages=count),
                            chunks=dict(path=str(cp),sha256=sha),chunk_count=len(chunks),declared_omissions=omissions))
        source = dict(parser_version=parser, institution='judicial_commission',document_type='report', notes=notes,
                      stored_text_sha256=digest(compact(pages).encode()))
        if part != 4:
            source['reviewed_ocr_sha256'] = texts[ocr.name]
        metadata.append(dict(source_id=sid,title=title,publisher=PUBLISHER,document_class='commission_report',
                             source_url=url,publication_date=None,source=source))
        audit.append(dict(source_id=sid,pages=count,chunks=len(chunks),blank_pages=len(omissions),
                          parser_version=parser,redactions=redactions))
    with (HERE.parent/'docs/phase-3/canonical-source-register.csv').open() as stream:
        header = next(csv.reader(stream))
    with (output/'register.csv').open('x',newline='') as stream:
        writer = csv.DictWriter(stream,fieldnames=header,lineterminator='\n')
        writer.writeheader()
        writer.writerows(rows)
    manifest = output/'batch.json'
    write(manifest,dict(sources=metadata))
    write(output/'inventory.json',dict(existing_batches=[],new_batches=[dict(
        manifest=dict(path=str(manifest),sha256=digest(manifest.read_bytes())),sources=entries)],
        source_identity_count=7,total_chunks=sum(r['chunks'] for r in audit),
        coverage_limits='Seven reviewed physical-page volumes. Contact and identity patterns redacted. Blank pages declared.'))
    write(output/'snapshot-audit.json',dict(volumes=audit))


if __name__ == '__main__':
    cli = argparse.ArgumentParser()
    cli.add_argument('--input', type=Path, required=True)
    cli.add_argument('--output', type=Path, required=True)
    args = cli.parse_args()
    try:
        build(args.input.resolve(), args.output.resolve())
    except Exception as error:
        raise SystemExit(str(error) if isinstance(error, ValueError) and re.fullmatch('[A-Z_]+',str(error))
                         else 'INVENTORY_FAILED_'+type(error).__name__) from None
