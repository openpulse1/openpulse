#!/usr/bin/env python3
"""Independently check trial evidence bindings, not semantic identity accuracy."""

import argparse
from collections import Counter
import hashlib
import json
from pathlib import Path
import sys


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


def verify(release_path, output):
    report = json.loads((output / "report.json").read_text())
    raw = release_path.read_bytes()
    if sha(raw) != report["release_sha256"]:
        raise ValueError("RELEASE_BINDING")
    manifest = json.loads(raw)
    if report["documents_total"] != len(manifest["documents"]) or report["per_document"] < 1:
        raise ValueError("DOCUMENT_COVERAGE")
    for name in ["passages.jsonl", "surface-forms.jsonl"]:
        if sha((output / name).read_bytes()) != report["output_sha256"][name]:
            raise ValueError("OUTPUT_BINDING")
    rows = {}
    ids = set()
    counts = Counter()
    observation_count = 0
    for line in (output / "passages.jsonl").read_text().splitlines():
        row = json.loads(line)
        if row["id"] in ids:
            raise ValueError("DUPLICATE_PASSAGE")
        ids.add(row["id"])
        rows.setdefault(row["source_id"], []).append(row)
        counts[row["status"]] += 1
        for observation in row["observations"]:
            counts[observation["decision"]] += 1
            observation_count += 1
            a, b = observation["start_char"], observation["end_char"]
            if not 0 <= a < b <= len(row["text"]) or row["text"][a:b] != observation["text"]:
                raise ValueError("EVIDENCE_SPAN")
            if not any(start <= a < b <= end for start, end in row["scopes"]):
                raise ValueError("EVIDENCE_OUTSIDE_SOURCE")
            if observation["decision"] == "unresolved_surface_form" and (observation.get("entity_id") or observation.get("identity_status") != "unresolved"):
                raise ValueError("UNRESOLVED_IDENTITY_PROMOTED")
    if len(rows) != report["documents_completed"]:
        raise ValueError("DOCUMENT_COVERAGE")
    for document in manifest["documents"]:
        selected = rows.pop(document["source_id"], [])
        if not selected:
            if report["status"] == "complete" and document["chunk_count"] > 0:
                raise ValueError("DOCUMENT_COVERAGE")
            continue
        count, limit = document["chunk_count"], report["per_document"]
        expected = list(range(count)) if count <= limit else ([count // 2] if limit == 1 else [i * (count - 1) // (limit - 1) for i in range(limit)])
        if sorted(row["source_chunk_index"] for row in selected) != expected:
            raise ValueError("SAMPLE_COVERAGE")
        ref = document["chunks"]
        artifact = manifest["artifacts"][ref["path"]]
        root = release_path.resolve().parent
        path = (root / artifact["path"]).resolve()
        if Path(artifact["path"]).is_absolute() or not path.is_relative_to(root):
            raise ValueError("ARTIFACT_ESCAPE")
        raw = path.read_bytes()
        if sha(raw) != ref["sha256"] or sha(raw) != artifact["sha256"]:
            raise ValueError("ARTIFACT_BINDING")
        chunks = json.loads(raw)["chunks"] if document["format"] == "legacy_json" else [json.loads(line) for line in raw.splitlines() if line]
        for row in selected:
            chunk = chunks[row["source_chunk_index"]]
            if row["text"] != chunk["text"] or sha(row["text"].encode()) != row["content_sha256"]:
                raise ValueError("PASSAGE_BINDING")
            if row["source_sha256"] != document["source"]["sha256"] or row["source_url"] != document.get("source_url"):
                raise ValueError("SOURCE_PROVENANCE")
            if row["source_identity"] != document["identity"] or row["publication_date"] != document.get("publication_date"):
                raise ValueError("SOURCE_PROVENANCE")
            if row["page_start"] != chunk["page_start"] or row["page_end"] != chunk["page_end"]:
                raise ValueError("PAGE_BINDING")
            expected_scopes = [[0, len(chunk["text"])]] if document["format"] == "legacy_json" else [[unit["start_char"], unit["end_char"]] for unit in chunk["units"]]
            if row["scopes"] != expected_scopes:
                raise ValueError("SCOPE_BINDING")
    if rows or len(ids) != report["sampled_passages"] or dict(counts) != report["counts"]:
        raise ValueError("REPORT_RECONCILIATION")
    return {"passages_verified": len(ids), "observation_spans_verified": observation_count,
            "semantic_accuracy_verified": False, "client_publication_eligible": False}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--release", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    try:
        print(json.dumps(verify(args.release, args.output)))
        return 0
    except (ValueError, KeyError, TypeError, IndexError, OSError) as error:
        print(f"VERIFICATION_FAILED: {error}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
