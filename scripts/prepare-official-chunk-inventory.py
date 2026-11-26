#!/usr/bin/env python3
"""Prepare a private Madlanga release inventory from a read-only snapshot on stdin."""
import argparse
import csv
from datetime import date
import hashlib
import json
from pathlib import Path
import re
import sys
import unicodedata


SOURCE_KEY = "madlanga-media"
SOURCE_URL = "https://criminaljusticecommission.org.za/media"
PUBLISHER = "Madlanga Commission"
RECORD_VERSION = "document_record_chunks_v1"
OCR_VERSION = "azure-di-prebuilt-read-2024-11-30-v1"
PHYSICAL_VERSION = re.compile(r"pdfjs-\d+\.\d+\.\d+-physical-pages-v2\Z")
UUID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\Z")
SHA = re.compile(r"[0-9a-f]{64}\Z")
GAZETTE = re.compile(r"Government.Gazette[_ —-]+Proclamation", re.I)
SPEECH = re.compile(r"(?:opening|chairpersons?)[_ -]+remarks", re.I)
WORD = re.compile(r"\S+")
MAX_WORDS = 400
MAX_CHARS = 4000

# Normalize digit glyphs for detection. Keep the printed spelling and accents
# elsewhere and record the source's original page digest separately.
DIGIT_SEPARATOR = r"[\s.()/‐‑–—-]*"
NUMBER_PREFIX = r"(?<![\w+])"
EMAIL = re.compile(
    r"[\w.!#$%&'*+/=?^_`{|}~+-]+\s*@\s*[\w-]+(?:\s*\.\s*[\w-]+){1,5}",
)
ID_NUMBER = re.compile(
    rf"(?<!\d)\d{{6}}{DIGIT_SEPARATOR}(?:\d{{7}}|(?:{DIGIT_SEPARATOR}[\dXx*•]){{7}})(?!\d)",
)
PHONE = re.compile(
    rf"{NUMBER_PREFIX}(?:\+\s*27|0027|27|\(?0\s*\d)({DIGIT_SEPARATOR}\d){{8,9}}(?!\d)",
)
LABELLED_NUMBER = re.compile(
    r"(?i)\b(?:id\s*(?:number|no\.?)|identity\s*(?:number|no\.?)|fax|tel(?:ephone)?|phone|cell(?:phone)?|mobile|whatsapp)"
    r"(?:[ \t]*[:=][ \t]*|[ \t]+)(?P<number>\+?\(?[\dXx*•](?:[ .()/‐‑–—-]*[\dXx*•]){6,14})(?!\d)"
)
PATTERNS = (("email", EMAIL), ("id_number", ID_NUMBER), ("labelled_number", LABELLED_NUMBER), ("phone", PHONE))
INVISIBLE = dict.fromkeys(map(ord, "\u00ad\u200b\u200c\u200d\u2060\ufeff"))
# Some commission PDFs map the "ti" ligature glyph to the digit 9 in their text
# layer ("Poli9cal", "Corrup9on"). Repair only on review, inside words, and never
# inside tokens made only of hex digits (hashes, identifiers).
TI_LIGATURE = re.compile(r"(?<=[A-Za-z])9(?=[a-z])")
ALNUM_TOKEN = re.compile(r"[A-Za-z0-9]+")
HEX_TOKEN = re.compile(r"[0-9A-Fa-f]+\Z")


def require(condition, code):
    if not condition:
        raise ValueError(code)


def hash_bytes(data):
    return hashlib.sha256(data).hexdigest()


def compact(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def detector_text(text):
    text = text.translate(INVISIBLE)
    return "".join(str(unicodedata.decimal(c)) if c.isdecimal() else c for c in text)


def privacy_hits(value):
    text = detector_text(value)
    return sum(len(list(pattern.finditer(text))) for _, pattern in PATTERNS) + text.count("@") - len(list(EMAIL.finditer(text)))


def sanitize(text):
    result = detector_text(text)
    counts = {}
    for kind, regex in PATTERNS:
        replacement = (lambda match: match[0][:match.start("number") - match.start()] + "[redacted number]") if kind == "labelled_number" else f"[redacted {kind}]"
        result, counts[kind] = regex.subn(replacement, result)
    require(not privacy_hits(result), "RESIDUAL_PRIVATE_PATTERN")
    return result, counts


def repair_ti_ligature(text):
    count = 0

    def token(match):
        nonlocal count
        value = match[0]
        if HEX_TOKEN.match(value):
            return value
        repaired, n = TI_LIGATURE.subn("ti", value)
        count += n
        return repaired

    return ALNUM_TOKEN.sub(token, text), count


def page_chunks(text):
    # Store source offsets into the redacted page. A boundary may omit only
    # whitespace between words and never drops or duplicates a printed word.
    start = end = None
    words = 0
    for word in WORD.finditer(text):
        require(word.end() - word.start() <= MAX_CHARS, "SOURCE_TOKEN_TOO_LONG")
        if start is not None and (words == MAX_WORDS or word.end() - start > MAX_CHARS):
            yield start, end, words
            start, words = None, 0
        if start is None:
            start = word.start()
        end = word.end()
        words += 1
    if start is not None:
        yield start, end, words


def source_entry(item, originals, output, omit_pages=frozenset(), repair_ligature=False, replace=False):
    native_id = item["native_id"]
    sid = "MADLANGA-MEDIA-" + native_id
    title = item["title"]
    parser = item["parser_version"]
    raw_sha = item["raw_sha256"]
    require(UUID.fullmatch(native_id) and SHA.fullmatch(raw_sha) and SHA.fullmatch(item["metadata_sha256"])
            and item["current_metadata_sha256"] == item["metadata_sha256"], "SOURCE_IDENTITY_OR_METADATA_DRIFT")
    require(title and title == title.strip() and not any(c in title for c in "\r\n") and not privacy_hits(title), "INVALID_OR_PRIVATE_TITLE")
    require(item["source_url"] == SOURCE_URL and item["storage_bucket"] == "official-source-archive"
            and item["storage_path"] == f"sha256/{raw_sha}.pdf", "SOURCE_ARCHIVE_SCOPE")
    # A reviewed replacement must target a title that is already published.
    require(item["existing_title_rows"] > 0 if replace else item["existing_title_rows"] == 0,
            "REPLACE_TARGET_MISSING" if replace else "TITLE_ALREADY_PRESENT")
    require(parser == OCR_VERSION or PHYSICAL_VERSION.fullmatch(parser), "UNSUPPORTED_STORED_PARSER")
    publication_date = item["publication_date"]
    require(publication_date is None or date.fromisoformat(publication_date).isoformat() == publication_date, "INVALID_PUBLICATION_DATE")
    original = originals / (raw_sha + ".pdf")
    data = original.read_bytes()
    require(data.startswith(b"%PDF-") and item["size_bytes"] == len(data) and hash_bytes(data) == raw_sha, "ORIGINAL_HASH_MISMATCH")
    pages = [{"physical_page": page["physical_page"], "text": page["text"]} for page in item["pages"]]
    require(1 <= item["page_count"] <= 500 and [p["physical_page"] for p in pages] == list(range(1, item["page_count"] + 1)),
            "PHYSICAL_PAGE_ORDER_MISMATCH")
    require(hash_bytes(compact(pages).encode("utf-8")) == item["text_sha256"], "STORED_TEXT_HASH_MISMATCH")

    chunks = []
    omissions = []
    redactions = {kind: 0 for kind, _ in PATTERNS}
    redacted_chars = 0
    ligature_repairs = 0
    for page in pages:
        page_number = page["physical_page"]
        if page_number in omit_pages:
            # Reviewed omission (e.g. OCR of a graphic that reads as invented
            # names and dates). The stored text and its digest stay unchanged.
            omissions.append({"physical_page": page_number, "reason": "unreadable OCR omitted by review"})
            continue
        clean, counts = sanitize(page["text"])
        if repair_ligature:
            clean, repaired = repair_ti_ligature(clean)
            ligature_repairs += repaired
        for kind, count in counts.items():
            redactions[kind] += count
        redacted_chars += len(clean)
        spans = list(page_chunks(clean))
        if not spans:
            omissions.append({"physical_page": page_number, "reason": "stored page has no text"})
        for start, end, words in spans:
            text = clean[start:end]
            digest = hash_bytes(text.encode("utf-8"))
            chunks.append({
                "schema_version": RECORD_VERSION, "chunk_id": f"{sid}-{len(chunks) + 1}",
                "source_id": sid, "source_sha256": raw_sha,
                "text": text, "text_sha256": digest, "page_start": page_number, "page_end": page_number,
                "word_count": words, "char_count": len(text), "review_approval": "pending", "retrieval_eligibility": "blocked",
                "units": [{"start_char": 0, "end_char": len(text), "text_sha256": digest,
                           "redacted_page_char_start": start, "redacted_page_char_end": end}],
            })
    require(chunks and not any(privacy_hits(chunk["text"]) for chunk in chunks), "CHUNK_PRIVACY_OR_COVERAGE")
    require(not repair_ligature or ligature_repairs > 0, "LIGATURE_REPAIR_UNUSED")
    disposition = "repair_replace" if replace else "new_ingest"
    chunk_bytes = "".join(compact(chunk) + "\n" for chunk in chunks).encode("utf-8")
    chunk_path = output / "chunks" / (sid + ".jsonl")
    digest = hash_bytes(chunk_bytes)
    classification = "speech" if SPEECH.search(title) else "press_release"
    chunk_path.write_bytes(chunk_bytes)
    relative_original = original.relative_to(output.parent.parent).as_posix()
    relative_chunks = chunk_path.relative_to(output.parent.parent).as_posix()
    row = {
        "source_id": sid, "source_title": title, "domain": "commissions", "publisher": PUBLISHER,
        "official_index_url": SOURCE_URL, "source_url": SOURCE_URL, "local_path": relative_original,
        "ingestion_source_sha256": digest, "ingestion_source_path": relative_chunks, "ingestion_source_root": "repaired",
        "document_class": classification, "evidence_state": "official_record", "source_authority": "primary_official",
        "factual_reliability": "authoritative_record", "publication_date": publication_date or "", "version": parser,
        "cadence": "once", "acquisition_method": "official_archive", "storage_mode": "canonical_chunks", "priority": "P2",
        "current_production_state": "present" if replace else "absent", "ingestion_disposition": disposition, "extraction_status": "ready_for_review",
        "review_approval": "pending", "ocr_status": "passed" if parser == OCR_VERSION else "not_required",
        "retrieval_eligibility": "blocked", "pages": item["page_count"], "extracted_chars": redacted_chars,
        "chars_per_page": f'{redacted_chars / item["page_count"]:.1f}', "observed_chunks_pmg": len(chunks),
        "chunking_version_proposed": RECORD_VERSION,
        "notes": "Portable prepared-chunk release only. Official record of the commission's published material."
                 + (f" Reviewed repair: {ligature_repairs} 'ti' ligatures the text layer stored as 9." if repair_ligature else ""),
    }
    source = {
        "source_id": sid, "title": title, "source": {"path": str(original), "sha256": raw_sha, "pages": item["page_count"]},
        "chunks": {"path": str(chunk_path), "sha256": digest}, "chunk_count": len(chunks), "declared_omissions": omissions,
    }
    metadata = {
        "source_id": sid, "title": title, "source_url": SOURCE_URL, "publisher": PUBLISHER, "document_class": classification,
        "publication_date": publication_date,
        "source": {"source_key": SOURCE_KEY, "native_id": native_id, "archive_bucket": item["storage_bucket"],
                   "archive_object": item["storage_path"], "version_metadata_sha256": item["metadata_sha256"],
                   "stored_text_sha256": item["text_sha256"], "parser_version": parser, "collected_at": item["collected_at"]},
    }
    ledger = {
        "source_id": sid, "title": title, "original_sha256": raw_sha, "stored_text_sha256": item["text_sha256"],
        "chunks_sha256": digest, "chunks": len(chunks), "pages": len(pages), "blank_pages": len(omissions),
        "parser_version": parser, "redactions": redactions, "ligature_repairs": ligature_repairs,
        "existing_title_rows": item["existing_title_rows"],
        "disposition": row["ingestion_disposition"],
    }
    return row, source, metadata, ledger


def write_json(path, payload):
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def prepare(snapshot, register, output, hold_originals=(), omit_pages=(), repair_ligatures=(), replace=()):
    output = output.resolve()
    require(snapshot["read_only"] == "on", "READ_ONLY_SNAPSHOT_REQUIRED")
    items = snapshot["documents"]
    require(items and all(item["source_key"] == SOURCE_KEY for item in items), "DOCUMENT_SOURCE_SCOPE")
    require(len({item["native_id"] for item in items}) == len(items), "DUPLICATE_NATIVE_ID")
    with register.open(encoding="utf-8", newline="") as stream:
        header = next(csv.reader(stream))
    selected, excluded, held = [], [], set()
    for item in items:
        reason = item["extraction_status"] or "no_stored_version"
        if reason == "ready_for_review":
            if GAZETTE.match(item["title"]):
                reason = "gazette_proclamation"
            elif item["native_id"] in hold_originals:
                require(SHA.fullmatch(item["raw_sha256"]) and not (output / "originals" / (item["raw_sha256"] + ".pdf")).exists(),
                        "ORIGINAL_HOLD_REQUIRES_MISSING_FILE")
                reason = "archived_original_missing"
                held.add(item["native_id"])
            else:
                selected.append(item)
                continue
        require(not privacy_hits(item["title"]), "PRIVATE_EXCLUDED_TITLE")
        excluded.append({"native_id": item["native_id"], "title": item["title"], "reason": reason,
                         "original_sha256": item["raw_sha256"]})
    require(held == set(hold_originals), "ORIGINAL_HOLD_SCOPE")
    require(selected and len({item["title"] for item in selected}) == len(selected), "MISSING_OR_DUPLICATE_TITLES")
    omissions = {}
    for target in omit_pages:
        native_id, _, page = target.partition(":")
        require(UUID.fullmatch(native_id) and page.isdigit(), "OMIT_PAGE_INVALID")
        omissions.setdefault(native_id, set()).add(int(page))
    by_id = {item["native_id"]: item for item in selected}
    require(all(native_id in by_id and pages <= set(range(1, by_id[native_id]["page_count"] + 1))
                and len(pages) < by_id[native_id]["page_count"] for native_id, pages in omissions.items()), "OMIT_PAGE_SCOPE")
    require(all(UUID.fullmatch(n) for n in (*repair_ligatures, *replace)), "REVIEWED_TARGET_INVALID")
    require(set(repair_ligatures) <= set(by_id) and set(replace) <= set(by_id), "REVIEWED_TARGET_SCOPE")
    originals = output / "originals"
    (output / "chunks").mkdir()
    built = [source_entry(item, originals, output, frozenset(omissions.get(item["native_id"], ())),
                          item["native_id"] in repair_ligatures, item["native_id"] in replace) for item in selected]
    rows, sources, metadata, receipt = map(list, zip(*built))
    for row in rows:
        row["last_checked"] = date.fromisoformat(snapshot["snapshot_at"][:10]).isoformat()
    with (output / "register.csv").open("x", encoding="utf-8", newline="") as stream:
        writer = csv.DictWriter(stream, fieldnames=header, lineterminator="\n")
        writer.writeheader()
        writer.writerows(rows)
    manifest = output / "batch.json"
    write_json(manifest, {"sources": metadata})
    write_json(output / "inventory.json", {
        "existing_batches": [], "new_batches": [{"manifest": {
            "path": str(manifest), "sha256": hash_bytes(manifest.read_bytes())}, "sources": sources}],
        "source_identity_count": len(sources), "total_chunks": sum(r["chunks"] for r in receipt),
        "coverage_limits": "Latest ready Madlanga media with verified archived originals. Gazette proclamations and pending extractions excluded. Contact and identity-number patterns redacted.",
    })
    write_json(output / "snapshot-audit.json", {
        "snapshot_at": snapshot["snapshot_at"], "read_only": snapshot["read_only"], "versions": snapshot["versions"],
        "catalogue_rows": len(items), "prepared": receipt, "excluded": excluded, "residual_privacy_patterns": 0,
    })


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--register", type=Path, required=True)
    cli.add_argument("--output", type=Path, required=True)
    cli.add_argument("--hold-original", action="append", default=[], metavar="NATIVE_ID")
    cli.add_argument("--omit-page", action="append", default=[], metavar="NATIVE_ID:PAGE")
    cli.add_argument("--repair-ligature", action="append", default=[], metavar="NATIVE_ID")
    cli.add_argument("--replace", action="append", default=[], metavar="NATIVE_ID")
    args = cli.parse_args()
    try:
        prepare(json.load(sys.stdin), args.register, args.output, args.hold_original, args.omit_page,
                args.repair_ligature, args.replace)
    except (ValueError, OSError, KeyError, TypeError):
        # Input contains private document text. Exception details must stay out of logs.
        print("OFFICIAL_CHUNK_PREPARATION_FAILED", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
