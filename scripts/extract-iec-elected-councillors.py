"""Prepare the hash-pinned IEC 2026 elected councillor workbook for offline release."""
import argparse
from collections import Counter
import csv
import hashlib
import json
from pathlib import Path, PurePosixPath
import re
from urllib.parse import urlsplit
from xml.etree import ElementTree as ET
from zipfile import ZipFile


WORKBOOK_SHA256 = "7d926cfdeba57f0d75ff5255f8b57281042cb0eef3e95c44487ac19ba6aaa4bc"
SOURCE = "LGE2026-elected-councillors"
TITLE = "2026 Local Government Elections — Final List of Elected Councillors"
PUBLISHER = "Electoral Commission of South Africa"
SHEET = "Full List"
PROVINCE_SHEETS = ("EC", "FS", "GP", "KZN", "LIM", "MP", "NW", "NC", "WC")
COLUMNS = ("Province", "Municipality", "Party", r"Ward \ List Order", "Surname", "Full Name", "SeatType")
POSITION_LABELS = {
    "LC Ward": "code", "MC Ward": "code",
    "LC PR": "list position", "MC PR": "list position", 'DC "40%"': "list position",
}
# Plain-language seat names, so a chunk can be found by "ward councillor" or "PR councillor".
SEAT_LABELS = {
    "LC Ward": "local council ward councillor", "MC Ward": "metropolitan council ward councillor",
    "LC PR": "local council proportional representation (PR) councillor",
    "MC PR": "metropolitan council proportional representation (PR) councillor",
    'DC "40%"': "district council 40% list councillor",
}
# Every chunk opens with one context line; record text is budgeted around it.
HEADER_WORD_BUDGET = 40
HEADER_CHAR_BUDGET = 400
EXPECTED_SEATS = {"LC Ward": 3731, "LC PR": 3591, "MC Ward": 745, "MC PR": 742, 'DC "40%"': 692}
REGISTER_HEADER = (
    "source_id source_title domain publisher official_index_url source_url local_path "
    "ingestion_source_root ingestion_source_path ingestion_source_sha256 document_class "
    "evidence_state source_authority factual_reliability leading_indicator_value election_scope "
    "publication_date version supersedes cadence acquisition_method storage_mode priority "
    "current_production_state ingestion_disposition extraction_status review_approval ocr_status "
    "retrieval_eligibility chars_per_page pages extracted_chars observed_chunks_pmg "
    "chunking_version_current chunking_version_proposed last_checked notes"
).split()
# A national ID has thirteen digits. Cover the IEC candidate lists' masked forms as well.
PERSONAL_ID = re.compile(
    r"(?<![\w*])[0-9](?:[ .-]?[0-9]){12}(?![\w*])"
    r"|(?<![\w*])(?:[0-9]{4,7}[Xx*]{3,9}[0-9]{0,5}|[Xx*]{3,9}[0-9]{4,7})(?![\w*])"
)
RELATIONSHIP_ID = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id"


def require(test, code):
    if not test:
        raise ValueError(code)


def file_hash(path):
    with path.open("rb") as stream:
        return hashlib.sha256(stream.read()).hexdigest()


def text_hash(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def artifact(path):
    return {"path": str(path), "sha256": file_hash(path)}


def write_json(path, data):
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def read_sheet(workbook, target, strings):
    root = ET.fromstring(workbook.read(target))
    rows = []
    for expected_row, row in enumerate(root.findall("./{*}sheetData/{*}row"), 1):
        number = int(row.attrib["r"])
        require(number == expected_row, "NONCONTIGUOUS_WORKSHEET_ROWS")
        values = []
        for column, cell in enumerate(row.findall("{*}c")):
            require(column < len(COLUMNS) and cell.get("r") == f"{chr(65 + column)}{number}",
                    "UNEXPECTED_WORKSHEET_CELL")
            require(cell.find("{*}f") is None, "FORMULA_CELL")
            value = cell.findtext("{*}v", default="")
            kind = cell.get("t", "n")
            require(kind in {"s", "n"}, "UNEXPECTED_CELL_TYPE")
            if kind == "s":
                index = int(value)
                require(0 <= index < len(strings), "INVALID_SHARED_STRING_INDEX")
                value = strings[index]
            values.append(value)
        require(len(values) == len(COLUMNS), "UNEXPECTED_WORKSHEET_COLUMN_COUNT")
        if number == 1:
            require(tuple(values) == COLUMNS, "UNEXPECTED_WORKSHEET_HEADER")
            continue
        require(all(value.strip() for value in values), "EMPTY_WORKSHEET_FIELD")
        require(not any(PERSONAL_ID.search(value) for value in values), "PERSONAL_ID_PATTERN")
        rows.append((number, tuple(values)))
    return rows


def read_workbook(path):
    with ZipFile(path) as workbook:
        shared = ET.fromstring(workbook.read("xl/sharedStrings.xml"))
        strings = ["".join(node.text or "" for node in item.findall(".//{*}t"))
                   for item in shared.findall("{*}si")]
        require(not any(PERSONAL_ID.search(value) for value in strings), "PERSONAL_ID_PATTERN")
        book = ET.fromstring(workbook.read("xl/workbook.xml"))
        relationships = ET.fromstring(workbook.read("xl/_rels/workbook.xml.rels"))
        targets = {item.attrib["Id"]: item.attrib["Target"] for item in relationships
                   if item.attrib["Type"].endswith("/worksheet") and item.get("TargetMode") != "External"}
        sheets = {}
        for sheet in book.findall("./{*}sheets/{*}sheet"):
            name = sheet.attrib["name"]
            require(name not in sheets, "DUPLICATE_SHEET_NAME")
            target = PurePosixPath(targets[sheet.attrib[RELATIONSHIP_ID]])
            require(target.parent == PurePosixPath("worksheets"), "UNEXPECTED_SHEET_TARGET")
            sheets[name] = read_sheet(workbook, f"xl/{target}", strings)
    require(set(sheets) == {SHEET, *PROVINCE_SHEETS}, "UNEXPECTED_WORKBOOK_SHEETS")
    return sheets


def reconcile(sheets):
    full = Counter(values for _, values in sheets[SHEET])
    provinces = Counter()
    for name in PROVINCE_SHEETS:
        provinces.update(values for _, values in sheets[name])
    counts = {
        "full_list_rows": full.total(),
        "province_sheet_rows": provinces.total(),
        "municipalities": len({values[:2] for values in full}),
        "parties": len({values[2] for values in full}),
        "seat_types": dict(sorted(Counter(values[6] for _, values in sheets[SHEET]).items())),
    }
    expected = {
        "full_list_rows": 9501, "province_sheet_rows": 9501, "municipalities": 256,
        "parties": 231, "seat_types": EXPECTED_SEATS,
    }
    report = {
        **counts,
        "workbook_sha256": WORKBOOK_SHA256,
        "last_physical_row": sheets[SHEET][-1][0],
        "data_from_physical_row": 2,
        "seat_type_source_spelling": {'DC "40%"': "DC 40%"},
        "province_sheets": {key: len(sheets[key]) for key in PROVINCE_SHEETS},
        "full_list_only": (full - provinces).total(),
        "province_sheets_only": (provinces - full).total(),
        "count_mismatches": {key: {"expected": value, "actual": counts[key]}
                             for key, value in expected.items() if counts[key] != value},
    }
    print(json.dumps(report, sort_keys=True))
    require(not (report["full_list_only"] or report["province_sheets_only"] or report["count_mismatches"]),
            "WORKBOOK_RECONCILIATION_FAILED")
    return report


def record_text(values):
    province, council, party, position, surname, names, seat = (" ".join(value.split()) for value in values)
    # Surname-first form keeps the two printed name fields distinct.
    return (f"{surname}, {names} ({party}). {council}, {province}. "
            f"{SEAT_LABELS[seat]}: {seat} ({POSITION_LABELS[seat]} {position}).")


def chunks(rows):
    lines = []
    units = []
    count = 0
    council = None
    words = 0
    end = 0
    for row, values in rows:
        text = record_text(values)
        words_in_row = len(text.split())
        require(words_in_row <= 400 - HEADER_WORD_BUDGET and len(text) <= 4000 - HEADER_CHAR_BUDGET,
                "ROW_EXCEEDS_CHUNK_LIMIT")
        if units and (values[:2] != council or words + words_in_row > 400 - HEADER_WORD_BUDGET
                      or end + 1 + len(text) > 4000 - HEADER_CHAR_BUDGET):
            count += 1
            yield make_chunk(count, lines, units, council)
            lines, units, words, end = [], [], 0, 0
        start = end + bool(units)
        end = start + len(text)
        lines.append(text)
        units.append({"row": row, "start_char": start, "end_char": end, "text_sha256": text_hash(text)})
        council = values[:2]
        words += words_in_row
    if units:
        yield make_chunk(count + 1, lines, units, council)


def make_chunk(count, lines, units, council):
    province, municipality = (" ".join(value.split()) for value in council)
    first, last = units[0]["row"], units[-1]["row"]
    rows = f"row {first}" if first == last else f"rows {first}-{last}"
    header = (f"Prepared document extract: {TITLE} ({PUBLISHER}). Elected councillors for "
              f"{municipality}, {province}. Sheet \"{SHEET}\", {rows}.")
    require(len(header.split()) <= HEADER_WORD_BUDGET and len(header) <= HEADER_CHAR_BUDGET, "HEADER_TOO_LONG")
    shift = len(header) + 1
    units = [{**unit, "start_char": unit["start_char"] + shift, "end_char": unit["end_char"] + shift} for unit in units]
    text = header + "\n" + "\n".join(lines)
    words = len(text.split())
    require(words <= 400 and len(text) <= 4000, "CHUNK_LIMIT")
    for unit in units:
        require(text_hash(text[unit["start_char"]:unit["end_char"]]) == unit["text_sha256"], "UNIT_OFFSET")
    return {
        "schema_version": "document_record_chunks_v1", "chunk_id": f"{SOURCE}:chunk-{count}",
        "source_id": SOURCE, "source_sha256": WORKBOOK_SHA256,
        "page_reference_basis": "source_table_row_1_based", "source_table": SHEET,
        "page_start": units[0]["row"], "page_end": units[-1]["row"],
        "text": text, "text_sha256": text_hash(text), "word_count": words, "char_count": len(text),
        "review_approval": "pending", "retrieval_eligibility": "blocked", "units": units,
    }


def prepare(package, source_url):
    source_url_parts = urlsplit(source_url)
    require(source_url_parts.scheme == "https" and source_url_parts.netloc in
            {"www.elections.org.za", "elections.org.za", "results.elections.org.za"}
            and not (source_url_parts.fragment or PERSONAL_ID.search(source_url)), "INVALID_IEC_SOURCE_URL")
    workbook = package / "councillors.xlsx"
    require(file_hash(workbook) == WORKBOOK_SHA256, "WORKBOOK_HASH_MISMATCH")
    sheets = read_workbook(workbook)
    report = reconcile(sheets)
    rows = sheets[SHEET]
    records = list(chunks(rows))
    require([unit["row"] for chunk in records for unit in chunk["units"]] == [row for row, _ in rows],
            "CHUNK_ROW_COVERAGE")
    output = package / "release-input"
    output.mkdir()
    reconciliation = output / "reconciliation.json"
    write_json(reconciliation, report)
    chunk_file = output / "full-list.chunks.jsonl"
    with chunk_file.open("w", encoding="utf-8") as stream:
        for chunk in records:
            stream.write(json.dumps(chunk, ensure_ascii=False) + "\n")
    selected = {
        "source_id": SOURCE, "source": {**artifact(workbook), "pages": report["last_physical_row"]},
        "chunks": artifact(chunk_file), "chunk_count": len(records),
    }
    batch_file = output / "batch-manifest.json"
    write_json(batch_file, {"schema_version": "document_chunk_batch_v1", "status": "prepared_for_review", "sources": [{
        **selected, "title": TITLE, "publisher": PUBLISHER, "source_url": source_url,
        "document_class": "election_result", "source": {
            **selected["source"], "url": source_url, "source_table": SHEET,
            "page_reference_basis": "source_table_row_1_based",
            "reconciliation": artifact(reconciliation), "extractor": artifact(package / "extract.py"),
        },
    }]})
    write_json(output / "inventory.json", {
        "source_identity_count": 1, "total_chunks": len(records), "existing_batches": [],
        "new_batches": [{"manifest": artifact(batch_file), "sources": [selected]}],
        "coverage_limits": "Full List data starts at physical row 2. Row 1 is the header. "
                           "Province sheets are duplicate views used for reconciliation.",
    })
    with (output / "register.csv").open("w", encoding="utf-8", newline="") as stream:
        writer = csv.DictWriter(stream, fieldnames=REGISTER_HEADER)
        writer.writeheader()
        writer.writerow({
            "source_id": SOURCE, "source_title": TITLE, "domain": "elections",
            "publisher": PUBLISHER, "official_index_url": source_url, "source_url": source_url,
            "local_path": workbook.name, "ingestion_source_root": "repaired",
            "ingestion_source_path": f"release-input/{chunk_file.name}",
            "ingestion_source_sha256": selected["chunks"]["sha256"], "document_class": "election_result",
            "source_authority": "official", "election_scope": "2026 local government elections",
            "storage_mode": "canonical_chunks", "ingestion_disposition": "new_ingest",
            "review_approval": "pending", "retrieval_eligibility": "blocked",
            "pages": report["last_physical_row"], "observed_chunks_pmg": len(records),
            "chunking_version_proposed": "document_record_chunks_v1",
        })
    print(json.dumps({"chunks": len(records), "records": len(rows), "first_row": rows[0][0],
                      "last_row": rows[-1][0], "max_words": max(c["word_count"] for c in records),
                      "max_chars": max(c["char_count"] for c in records)}))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--package", type=Path, default=Path(__file__).resolve().parent)
    parser.add_argument("--source-url", required=True)
    args = parser.parse_args()
    try:
        prepare(args.package.resolve(), args.source_url)
    except (ValueError, OSError, ET.ParseError, KeyError) as error:
        # Unexpected parser data may contain personal information.
        code = str(error)
        parser.exit(1, f"{code if re.fullmatch(r'[A-Z_]+', code) else 'EXTRACTION_FAILED'}\n")


if __name__ == "__main__":
    main()
