#!/usr/bin/env python3
"""Prepare a private official-document release inventory from a read-only snapshot on stdin.

Sources: the Madlanga commission media (default) and Government Gazette notices, which also
need the reviewed tier file from scripts/gazette-tiers.ts (political and policy admitted by
default; a reviewed release can admit the other tiers with --admit-tier)."""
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
GAZETTE_KEY = "govza-notices"
GAZETTE_INDEX = "https://www.gov.za/documents/notices"
GAZETTE_NATIVE_ID = re.compile(r"/documents/notices/(?:[a-z0-9-]|%[0-9A-F]{2}){1,300}\Z")
PERCENT_OCTET = re.compile(r"%[0-9A-F]{2}")
GAZETTE_NUMBER = re.compile(r"G \d{4,6}\Z")
GAZETTE_TIERS_VERSION = "gazette_tiers_v1"
GAZETTE_ADMITTED = ("political", "policy")
GAZETTE_OPTIONAL = ("routine", "unclassified")
PROFILES = {
    SOURCE_KEY: {"prefix": "MADLANGA-MEDIA-", "publisher": PUBLISHER, "domain": "commissions", "index": SOURCE_URL,
                 "notes": "Official record of the commission's published material.",
                 "coverage": "Latest ready Madlanga media with verified archived originals. Gazette proclamations and pending extractions excluded."},
    GAZETTE_KEY: {"prefix": "GOVZA-NOTICE-", "publisher": "Government Gazette", "domain": "government_direction",
                  "index": GAZETTE_INDEX,
                  "notes": "Official Government Gazette notice; admitted by its reviewed relevance tier.",
                  "coverage": "Latest ready Government Gazette notices with verified archived originals. Duplicate and pending notices excluded."},
}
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
# Python counts these control characters as spaces and the release loader does not.
# Store a plain space so both sides count the same words.
INVISIBLE.update(dict.fromkeys(map(ord, "\x1c\x1d\x1e\x1f\x85"), " "))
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


def gazette_title(item):
    """Gazette titles repeat across notices; the knowledge title adds the gazette number and date."""
    require(GAZETTE_NUMBER.fullmatch(item.get("gazette_number") or "") and item["publication_date"], "GAZETTE_NUMBER_OR_DATE_MISSING")
    title = f'{item["title"]} (Government Gazette {item["gazette_number"]}, {item["publication_date"]})'
    require(item.get("knowledge_title") == title, "KNOWLEDGE_TITLE_MISMATCH")
    return title


def chunk_pages(pages, sid, raw_sha, omit_pages=frozenset(), repair_ligature=False, sanitizer=sanitize, residual=privacy_hits):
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
        clean, counts = sanitizer(page["text"])
        if repair_ligature:
            clean, repaired = repair_ti_ligature(clean)
            ligature_repairs += repaired
        for kind, count in counts.items():
            redactions[kind] = redactions.get(kind, 0) + count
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
    require(chunks and not any(residual(chunk["text"]) for chunk in chunks), "CHUNK_PRIVACY_OR_COVERAGE")
    require(not repair_ligature or ligature_repairs > 0, "LIGATURE_REPAIR_UNUSED")
    return chunks, omissions, redactions, redacted_chars, ligature_repairs


def source_entry(item, originals, output, omit_pages=frozenset(), repair_ligature=False, replace=False):
    native_id = item["native_id"]
    gazette = item["source_key"] == GAZETTE_KEY
    profile = PROFILES[item["source_key"]]
    if gazette:
        require(GAZETTE_NATIVE_ID.fullmatch(native_id), "SOURCE_IDENTITY_OR_METADATA_DRIFT")
        # gov.za slugs percent-encode punctuation such as a curly apostrophe; drop it from the id.
        sid = profile["prefix"] + PERCENT_OCTET.sub("", native_id.rsplit("/", 1)[1]).upper()
        source_url = "https://www.gov.za" + native_id
    else:
        require(UUID.fullmatch(native_id), "SOURCE_IDENTITY_OR_METADATA_DRIFT")
        sid = profile["prefix"] + native_id
        source_url = SOURCE_URL
    raw_title = item["title"]
    parser = item["parser_version"]
    raw_sha = item["raw_sha256"]
    require(SHA.fullmatch(raw_sha) and SHA.fullmatch(item["metadata_sha256"])
            and item["current_metadata_sha256"] == item["metadata_sha256"], "SOURCE_IDENTITY_OR_METADATA_DRIFT")
    require(raw_title and raw_title == raw_title.strip() and not any(c in raw_title for c in "\r\n") and not privacy_hits(raw_title),
            "INVALID_OR_PRIVATE_TITLE")
    title = gazette_title(item) if gazette else raw_title
    require(item["source_url"] == source_url and item["storage_bucket"] == "official-source-archive"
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

    chunks, omissions, redactions, redacted_chars, ligature_repairs = chunk_pages(
        pages, sid, raw_sha, omit_pages, repair_ligature)
    disposition = "repair_replace" if replace else "new_ingest"
    chunk_bytes = "".join(compact(chunk) + "\n" for chunk in chunks).encode("utf-8")
    chunk_path = output / "chunks" / (sid + ".jsonl")
    digest = hash_bytes(chunk_bytes)
    classification = "gazette_notice" if gazette else "speech" if SPEECH.search(title) else "press_release"
    chunk_path.write_bytes(chunk_bytes)
    relative_original = original.relative_to(output.parent.parent).as_posix()
    relative_chunks = chunk_path.relative_to(output.parent.parent).as_posix()
    row = {
        "source_id": sid, "source_title": title, "domain": profile["domain"], "publisher": profile["publisher"],
        "official_index_url": profile["index"], "source_url": source_url, "local_path": relative_original,
        "ingestion_source_sha256": digest, "ingestion_source_path": relative_chunks, "ingestion_source_root": "repaired",
        "document_class": classification, "evidence_state": "official_record", "source_authority": "primary_official",
        "factual_reliability": "authoritative_record", "publication_date": publication_date or "", "version": parser,
        "cadence": "once", "acquisition_method": "official_archive", "storage_mode": "canonical_chunks", "priority": "P2",
        "current_production_state": "present" if replace else "absent", "ingestion_disposition": disposition, "extraction_status": "ready_for_review",
        "review_approval": "pending", "ocr_status": "passed" if parser == OCR_VERSION else "not_required",
        "retrieval_eligibility": "blocked", "pages": item["page_count"], "extracted_chars": redacted_chars,
        "chars_per_page": f'{redacted_chars / item["page_count"]:.1f}', "observed_chunks_pmg": len(chunks),
        "chunking_version_proposed": RECORD_VERSION,
        "notes": "Portable prepared-chunk release only. " + profile["notes"]
                 + (f" Reviewed repair: {ligature_repairs} 'ti' ligatures the text layer stored as 9." if repair_ligature else ""),
    }
    source = {
        "source_id": sid, "title": title, "source": {"path": str(original), "sha256": raw_sha, "pages": item["page_count"]},
        "chunks": {"path": str(chunk_path), "sha256": digest}, "chunk_count": len(chunks), "declared_omissions": omissions,
    }
    metadata = {
        "source_id": sid, "title": title, "source_url": source_url, "publisher": profile["publisher"], "document_class": classification,
        "publication_date": publication_date,
        "source": {"source_key": item["source_key"], "native_id": native_id, "archive_bucket": item["storage_bucket"],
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


def load_tiers(tiers_path, tiers_sha, snapshot_bytes, items):
    """The reviewed tier file must be built from this exact snapshot and cover every notice."""
    raw = tiers_path.read_bytes()
    require(hash_bytes(raw) == tiers_sha, "TIERS_HASH_MISMATCH")
    tiers = json.loads(raw)
    require(tiers.get("version") == GAZETTE_TIERS_VERSION and tiers.get("snapshot_sha256") == hash_bytes(snapshot_bytes),
            "TIERS_SNAPSHOT_MISMATCH")
    by_id = {row["native_id"]: row for row in tiers["tiers"]}
    require(len(by_id) == len(tiers["tiers"]) == len(items), "TIERS_COVERAGE")
    for item in items:
        row = by_id.get(item["native_id"])
        require(row and row["title_sha256"] == hash_bytes(item["title"].encode("utf-8"))
                and row["tier"] in ("political", "policy", "routine", "unclassified"), "TIERS_COVERAGE")
    return {native_id: row["tier"] for native_id, row in by_id.items()}


def prepare(snapshot, register, output, hold_originals=(), omit_pages=(), repair_ligatures=(), replace=(),
            source=SOURCE_KEY, snapshot_bytes=None, tiers_path=None, tiers_sha=None, admit_tiers=()):
    output = output.resolve()
    require(snapshot["read_only"] == "on", "READ_ONLY_SNAPSHOT_REQUIRED")
    require(source in PROFILES, "DOCUMENT_SOURCE_SCOPE")
    items = snapshot["documents"]
    require(items and all(item["source_key"] == source for item in items), "DOCUMENT_SOURCE_SCOPE")
    require(len({item["native_id"] for item in items}) == len(items), "DUPLICATE_NATIVE_ID")
    gazette = source == GAZETTE_KEY
    native = GAZETTE_NATIVE_ID if gazette else UUID
    require(gazette == bool(tiers_path) == bool(tiers_sha), "TIERS_REQUIRED_FOR_GAZETTE_ONLY")
    require(set(admit_tiers) <= set(GAZETTE_OPTIONAL) and (gazette or not admit_tiers), "ADMITTED_TIER_INVALID")
    admitted = (*GAZETTE_ADMITTED, *sorted(set(admit_tiers)))
    tiers = load_tiers(tiers_path, tiers_sha, snapshot_bytes, items) if gazette else {}
    originals_seen = set()
    with register.open(encoding="utf-8", newline="") as stream:
        header = next(csv.reader(stream))
    selected, excluded, held = [], [], set()
    for item in items:
        reason = item["extraction_status"] or "no_stored_version"
        if reason == "ready_for_review":
            if gazette and tiers[item["native_id"]] not in admitted:
                reason = "gazette_" + tiers[item["native_id"]]
            elif gazette and item["raw_sha256"] in originals_seen:
                reason = "duplicate_original"
            elif not gazette and GAZETTE.match(item["title"]):
                reason = "gazette_proclamation"
            elif item["native_id"] in hold_originals:
                require(SHA.fullmatch(item["raw_sha256"]) and not (output / "originals" / (item["raw_sha256"] + ".pdf")).exists(),
                        "ORIGINAL_HOLD_REQUIRES_MISSING_FILE")
                reason = "archived_original_missing"
                held.add(item["native_id"])
            else:
                selected.append(item)
                originals_seen.add(item["raw_sha256"])
                continue
        entry = {"native_id": item["native_id"], "title": item["title"], "reason": reason,
                 "original_sha256": item["raw_sha256"]}
        if privacy_hits(item["title"]):
            # Excluded Gazette titles (estates, land claims) can carry numbers that match the
            # contact patterns. They are never published; the audit keeps only their hash.
            require(gazette, "PRIVATE_EXCLUDED_TITLE")
            entry["title"] = None
            entry["title_sha256"] = hash_bytes(item["title"].encode("utf-8"))
        excluded.append(entry)
    require(held == set(hold_originals), "ORIGINAL_HOLD_SCOPE")
    title_key = "knowledge_title" if gazette else "title"
    require(selected and len({item[title_key] for item in selected}) == len(selected), "MISSING_OR_DUPLICATE_TITLES")
    omissions = {}
    for target in omit_pages:
        native_id, _, page = target.partition(":")
        require(native.fullmatch(native_id) and page.isdigit(), "OMIT_PAGE_INVALID")
        omissions.setdefault(native_id, set()).add(int(page))
    by_id = {item["native_id"]: item for item in selected}
    require(all(native_id in by_id and pages <= set(range(1, by_id[native_id]["page_count"] + 1))
                and len(pages) < by_id[native_id]["page_count"] for native_id, pages in omissions.items()), "OMIT_PAGE_SCOPE")
    require(all(native.fullmatch(n) for n in (*repair_ligatures, *replace)), "REVIEWED_TARGET_INVALID")
    require(set(repair_ligatures) <= set(by_id) and set(replace) <= set(by_id), "REVIEWED_TARGET_SCOPE")
    originals = output / "originals"
    (output / "chunks").mkdir()
    built = [source_entry(item, originals, output, frozenset(omissions.get(item["native_id"], ())),
                          item["native_id"] in repair_ligatures, item["native_id"] in replace) for item in selected]
    rows, sources, metadata, receipt = map(list, zip(*built))
    require(len({row["source_id"] for row in rows}) == len(rows), "DUPLICATE_SOURCE_ID")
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
        "coverage_limits": PROFILES[source]["coverage"] + (f" Admitted tiers: {', '.join(admitted)}." if gazette else "") + " Contact and identity-number patterns redacted.",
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
    cli.add_argument("--source", choices=sorted(PROFILES), default=SOURCE_KEY)
    cli.add_argument("--tiers", type=Path, help="gazette tier file from scripts/gazette-tiers.ts")
    cli.add_argument("--tiers-sha256")
    cli.add_argument("--admit-tier", action="append", default=[], choices=GAZETTE_OPTIONAL,
                     help="also admit this gazette tier after a reviewed decision")
    args = cli.parse_args()
    try:
        raw = sys.stdin.buffer.read()
        prepare(json.loads(raw), args.register, args.output, args.hold_original, args.omit_page,
                args.repair_ligature, args.replace, args.source, raw, args.tiers, args.tiers_sha256,
                args.admit_tier)
    except (ValueError, OSError, KeyError, TypeError):
        # Input contains private document text. Exception details must stay out of logs.
        print("OFFICIAL_CHUNK_PREPARATION_FAILED", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
