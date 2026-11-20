#!/usr/bin/env python3
"""Audit frozen source passages locally. Never imports credentials or writes to a service."""

import argparse
from collections import Counter
import fcntl
import hashlib
import importlib.util
import json
from pathlib import Path
import re
import sqlite3
import sys
import time


SPEC = importlib.util.spec_from_file_location("mention_rules", Path(__file__).with_name("prepare-knowledge-enrichment.py"))
RULES = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(RULES)
VERSION = "entity_allocation_trial_v1"
# These are leads, never verified people. Restrict discovery to explicit titles
# and structured name fields; capitalization alone is insufficient evidence.
NAME = r"[A-ZÀ-ÖØ-Þ][^\W\d_]*(?:[’'-][^\W\d_]+)*"
PERSON = re.compile(r"\b(?:Mr|Mrs|Ms|Dr|Prof|Professor|Justice|Advocate|Minister|Councillor|Commissioner)\.?\s+"
                    r"(?P<name>" + NAME + r"(?:[ \t]+(?:van|der|de|le|" + NAME + r")){1,4})\b")
FIELD = re.compile(r"\b(?:Candidate name|Full name|Donor name|Donor)\s*[:=]\s*(?P<name>[^|;\n]{3,160})", re.I)
NAME_TAIL = re.compile(r"(?:[’']s\b|\s+(?:Acting|Chief|Justice|Minister|Initial|Supplementary|Affidavit|Counsel|Commission|Local|District|Municipality)\b)")
FIELD_TAIL = re.compile(r"\.\s+(?:Receipt date|Donation type|Amount as printed|Cumulative amount|Recipient party)\b", re.I)
GENERATED = re.compile(r"(?:Source row|Named-entity anchor|Preparation citation|Source SHA256):[^\n]*")


def digest(value):
    return hashlib.sha256(value).hexdigest()


def encoded(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def leads(text, start=0, end=None):
    end = len(text) if end is None else end
    seen = set()
    for pattern, basis in [(PERSON, "titled_name"), (FIELD, "structured_name_field")]:
        for match in pattern.finditer(text, start, end):
            a, b = match.span("name")
            if basis == "titled_name":
                tail = NAME_TAIL.search(text, a, b)
                if tail:
                    b = tail.start()
            else:
                tail = FIELD_TAIL.search(text, a, b)
                if tail:
                    b = tail.start()
            while b > a and text[b - 1].isspace():
                b -= 1
            if basis == "titled_name" and len(RULES.normal(text[a:b]).split()) < 2:
                continue
            if (a, b) not in seen:
                seen.add((a, b))
                yield {"text": text[a:b], "start_char": a, "end_char": b, "basis": basis}


def source_segments(text, scopes):
    for start, end in scopes:
        if not 0 <= start < end <= len(text):
            raise ValueError("INVALID_SCOPE")
        cursor = start
        for generated in GENERATED.finditer(text, start, end):
            if cursor < generated.start():
                yield cursor, generated.start()
            cursor = generated.end()
        if cursor < end:
            yield cursor, end


def audit_passage(text, scopes, matchers):
    observations = []
    seen = set()
    for start, end in source_segments(text, scopes):
        tags = RULES.enrich(text, matchers, start, end)
        known = tags["evidence"]["entities"]
        ambiguous = tags["ambiguous_entity_mentions"]
        for row in known:
            observations.append({**row, "decision": "existing_identity_match_proposal"})
        for row in ambiguous:
            observations.append({**row, "decision": "ambiguous_identity"})
        for row in leads(text, start, end):
            if row["basis"] == "titled_name" and RULES.place_name_context(text, row["start_char"], row["end_char"]):
                observations.append({**row, "decision": "place_reference_not_person"})
                continue
            # An overlapping longer name must not silently resolve to its prefix.
            covered = [item for item in known + ambiguous
                       if item["start_char"] <= row["start_char"] and item["end_char"] >= row["end_char"]]
            if covered:
                continue
            overlaps = [item for item in known if row["start_char"] <= item["start_char"] < row["end_char"]]
            if overlaps:
                for item in observations:
                    if item.get("entity_id") in {hit["entity_id"] for hit in overlaps}:
                        item["decision"] = "overlapping_name_unresolved"
            observations.append({**row, "decision": "unresolved_surface_form",
                                 "surface_key": digest(RULES.normal(row["text"]).encode()),
                                 "identity_status": "unresolved"})
    out = []
    for row in observations:
        key = (row["decision"], row["start_char"], row["end_char"], row.get("entity_id"))
        if key not in seen:
            seen.add(key)
            out.append(row)
    return out


def selected_indices(count, limit):
    # Spread across the document, including its last page; stable across restarts.
    if count <= limit:
        return list(range(count))
    if limit == 1:
        return [count // 2]
    return sorted({i * (count - 1) // (limit - 1) for i in range(limit)})


def bound_json(path, expected):
    raw = path.read_bytes()
    if digest(raw) != expected:
        raise ValueError("INPUT_HASH_MISMATCH")
    return json.loads(raw)


def run(release_path, release_sha, entity_path, entity_sha, output, per_document=20, max_documents=None):
    # Validate external bindings before creating any output, then serialize all
    # checkpoint and export operations for this directory.
    bound_json(release_path, release_sha)
    bound_json(entity_path, entity_sha)
    output.mkdir(parents=True, exist_ok=True)
    with (output / ".lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as error:
            raise ValueError("TRIAL_ALREADY_RUNNING") from error
        return run_locked(release_path, release_sha, entity_path, entity_sha, output, per_document, max_documents)


def run_locked(release_path, release_sha, entity_path, entity_sha, output, per_document=20, max_documents=None):
    if per_document < 1 or (max_documents is not None and max_documents < 1):
        raise ValueError("INVALID_BATCH_SIZE")
    release = bound_json(release_path, release_sha)
    snapshot = bound_json(entity_path, entity_sha)
    if release.get("schema_version") != "document_chunk_release_v1" or snapshot.get("schema_version") != "entity_identity_snapshot_v1":
        raise ValueError("INVALID_SCHEMA")
    matchers = RULES.entity_matchers(snapshot["entities"])
    binding = {"version": VERSION, "release_sha256": release_sha, "entity_snapshot_sha256": entity_sha,
               "implementation_sha256": digest(Path(__file__).read_bytes()),
               "mention_rules_sha256": digest(Path(RULES.__file__).read_bytes()), "per_document": per_document}
    documents = release["documents"]
    if len({d["source_id"] for d in documents}) != len(documents):
        raise ValueError("DUPLICATE_DOCUMENT_ID")
    output.mkdir(parents=True, exist_ok=True)
    started = time.monotonic()
    db = sqlite3.connect(output / "checkpoint.sqlite")
    try:
        db.executescript("""
            CREATE TABLE IF NOT EXISTS binding (id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS documents (id TEXT PRIMARY KEY, passage_count INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS passages (id TEXT PRIMARY KEY, source_id TEXT NOT NULL, payload TEXT NOT NULL);
        """)
        prior = db.execute("SELECT value FROM binding WHERE id=1").fetchone()
        if prior and prior[0] != encoded(binding):
            raise ValueError("CHECKPOINT_BINDING_MISMATCH")
        with db:
            db.execute("INSERT OR IGNORE INTO binding VALUES (1, ?)", (encoded(binding),))
        processed = 0
        processed_passages = 0
        for document in documents:
            if db.execute("SELECT 1 FROM documents WHERE id=?", (document["source_id"],)).fetchone():
                continue
            if max_documents is not None and processed >= max_documents:
                break
            raw = RULES.bound_bytes(release, release_path.resolve().parent, document["chunks"])
            chunks = json.loads(raw)["chunks"] if document["format"] == "legacy_json" else [json.loads(line) for line in raw.splitlines() if line]
            if len(chunks) != document["chunk_count"]:
                raise ValueError("CHUNK_COUNT_MISMATCH")
            indexes = selected_indices(len(chunks), per_document)
            with db:
                for index in indexes:
                    chunk = chunks[index]
                    text = chunk["text"]
                    if digest(text.encode()) != chunk.get("text_sha256", chunk.get("sha256")):
                        raise ValueError("PASSAGE_HASH_MISMATCH")
                    if not 1 <= chunk["page_start"] <= chunk["page_end"] <= document["source"]["pages"]:
                        raise ValueError("INVALID_PAGE")
                    scope = RULES.source_scope(chunk, document)
                    if document["format"] != "legacy_json":
                        if chunk["source_id"] != document["source_id"] or chunk["source_sha256"] != document["source"]["sha256"]:
                            raise ValueError("SOURCE_BINDING_MISMATCH")
                        scopes = [(unit["start_char"], unit["end_char"]) for unit in chunk["units"]]
                    else:
                        if chunk["index"] != index:
                            raise ValueError("CHUNK_ORDER_MISMATCH")
                        scopes = [(scope["start_char"], scope["end_char"])]
                    observations = audit_passage(text, scopes, matchers)
                    row_id = digest(encoded([document["source_id"], index, digest(text.encode())]).encode())
                    row = {"id": row_id, "source_id": document["source_id"], "source_identity": document["identity"],
                           "source_url": document.get("source_url"), "title": document.get("title"),
                           "publication_date": document.get("publication_date"),
                           "publisher": document.get("publisher"), "document_class": document.get("document_class"),
                           "source_sha256": document["source"]["sha256"], "source_chunk_index": index,
                           "content_sha256": digest(text.encode()), "page_start": chunk["page_start"],
                           "page_end": chunk["page_end"], "scopes": scopes, "text": text,
                           "observations": observations,
                           "status": "observations_found" if observations else "no_detection_not_proof_of_no_entity"}
                    db.execute("INSERT INTO passages VALUES (?, ?, ?)", (row_id, document["source_id"], encoded(row)))
                db.execute("INSERT INTO documents VALUES (?, ?)", (document["source_id"], len(indexes)))
            processed += 1
            processed_passages += len(indexes)
        counts = Counter()
        surfaces = {}
        passage_count = 0
        with (output / "passages.jsonl.tmp").open("w", encoding="utf-8") as stream:
            for (payload,) in db.execute("SELECT payload FROM passages ORDER BY source_id, id"):
                stream.write(payload + "\n")
                row = json.loads(payload)
                passage_count += 1
                counts[row["status"]] += 1
                for obs in row["observations"]:
                    counts[obs["decision"]] += 1
                    if obs["decision"] == "unresolved_surface_form":
                        item = surfaces.setdefault(obs["surface_key"], {"name": obs["text"], "sources": set(), "passages": set()})
                        item["sources"].add(row["source_sha256"])
                        item["passages"].add(row["content_sha256"])
        (output / "passages.jsonl.tmp").replace(output / "passages.jsonl")
        with (output / "surface-forms.jsonl.tmp").open("w", encoding="utf-8") as stream:
            for key, item in sorted(surfaces.items()):
                stream.write(encoded({"surface_key": key, "name": item["name"], "status": "unresolved",
                                      "distinct_document_hashes": len(item["sources"]), "distinct_passage_hashes": len(item["passages"]),
                                      "independent_publishers": None, "canonical_entity_id": None}) + "\n")
        (output / "surface-forms.jsonl.tmp").replace(output / "surface-forms.jsonl")
        completed = db.execute("SELECT COUNT(*) FROM documents").fetchone()[0]
        report = {**binding, "status": "complete" if completed == len(documents) else "checkpointed",
                  "documents_completed": completed, "documents_total": len(documents), "documents_processed_this_run": processed,
                  "sampled_passages": passage_count, "counts": dict(counts), "unresolved_surface_forms": len(surfaces),
                  "passages_processed_this_run": processed_passages,
                  "output_sha256": {name: digest((output / name).read_bytes()) for name in ["passages.jsonl", "surface-forms.jsonl"]},
                  "elapsed_seconds_this_run": round(time.monotonic() - started, 3), "database_writes": 0, "provider_calls": 0,
                  "local_checkpoint_writes": True, "precision": None, "recall": None,
                  "limitations": ["Stratified document sample, not a representative sample of every ingestion channel.",
                                 "Names are surface forms, not identities; repeated mentions do not establish corroboration.",
                                 "Title and field rules miss untitled names; no detection is not a negative label.",
                                 "Existing identity matches are proposals, not independently validated allocations.",
                                 "No official-register promotion, external research, or production writes are performed."]}
        (output / "report.json.tmp").write_text(json.dumps(report, indent=2) + "\n")
        (output / "report.json.tmp").replace(output / "report.json")
        return report
    finally:
        db.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--release", type=Path, required=True)
    parser.add_argument("--release-sha256", dest="release_sha", required=True)
    parser.add_argument("--entities", type=Path, required=True)
    parser.add_argument("--entities-sha256", required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--per-document", type=int, default=20)
    parser.add_argument("--max-documents", type=int)
    args = parser.parse_args()
    try:
        print(json.dumps(run(args.release, args.release_sha, args.entities, args.entities_sha256,
                             args.output, args.per_document, args.max_documents)))
        return 0
    except (ValueError, KeyError, TypeError, OSError, sqlite3.Error) as error:
        print(f"TRIAL_FAILED: {error}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
