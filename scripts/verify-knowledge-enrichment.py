#!/usr/bin/env python3
"""Independently check every proposal against frozen source passages and identities."""
import argparse
import csv
import hashlib
import io
import json
from pathlib import Path
import re
import sys
import unicodedata


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def bound(ref, release, root):
    item = release["artifacts"].get(ref["path"])
    if not item or item["sha256"] != ref["sha256"] or Path(item["path"]).is_absolute():
        raise ValueError("ARTIFACT_BINDING")
    path = (root / item["path"]).resolve()
    if not path.is_relative_to(root):
        raise ValueError("ARTIFACT_PATH")
    data = path.read_bytes()
    if digest(data) != item["sha256"]:
        raise ValueError("ARTIFACT_DIGEST")
    return data


def normalized_words(value):
    value = unicodedata.normalize("NFKC", value).lower()
    return " ".join("".join(c if c.isalnum() else " " for c in value).split())


def identity_forms(entities):
    identities = {}
    for entity in entities.values():
        metadata = entity.get("metadata") or {}
        aliases = metadata.get("aliases") or []
        if isinstance(aliases, str):
            aliases = [aliases]
        names = [(entity["name"], "canonical_name")]
        names += [(a, "stored_identity_alias") for a in [*aliases, metadata.get("alias")] if isinstance(a, str)]
        display_acronym = re.search(r"\(([A-Z][A-Z0-9+]{1,9})\)$", entity["name"])
        if display_acronym:
            names += [(entity["name"][:display_acronym.start()].strip(), "canonical_display_name"),
                      (display_acronym[1], "canonical_display_acronym")]
        for name, basis in names:
            words = normalized_words(name)
            if words and (entity["type"] != "person" or len(words.split()) > 1):
                identities.setdefault(words, {}).setdefault(entity["id"], []).append((name, basis))
    return identities


def check_span(proof, text):
    start, end = proof["start_char"], proof["end_char"]
    if not isinstance(start, int) or not isinstance(end, int) or not 0 <= start < end <= len(text) or text[start:end] != proof["text"]:
        raise ValueError("EVIDENCE_SPAN")
    if (start and text[start - 1].isalnum()) or (end < len(text) and text[end].isalnum()):
        raise ValueError("EVIDENCE_WORD_BOUNDARY")


def check_source_policy(policy, document, register, register_sha):
    aliases = {"iec": "iec", "electoral commission of south africa": "iec",
               "statssa": "statssa", "statistics south africa": "statssa"}
    if policy["source_authority"] is None:
        if policy["factual_reliability"] is not None or policy["basis"] != "review_required":
            raise ValueError("UNREVIEWED_SOURCE_POLICY")
        return
    if policy["register_sha256"] != register_sha:
        raise ValueError("SOURCE_POLICY_DIGEST")
    if policy["basis"] == "frozen_source_register":
        expected_ids = [document["identity"]]
    elif policy["basis"] == "frozen_register_issuer_and_document_class":
        issuer = aliases.get(document.get("publisher", "").lower())
        expected_ids = sorted(sid for sid, row in register.items() if issuer is not None
                              and aliases.get(row.get("publisher", "").lower()) == issuer
                              and row.get("document_class") == document.get("document_class"))
    else:
        raise ValueError("SOURCE_POLICY_BASIS")
    if not expected_ids or policy["policy_source_ids"] != expected_ids:
        raise ValueError("SOURCE_POLICY_IDENTITY")
    expected = (policy["source_authority"], policy["factual_reliability"])
    if any((register[sid]["source_authority"], register[sid]["factual_reliability"]) != expected for sid in expected_ids):
        raise ValueError("SOURCE_POLICY")


def verify(release_file, release_sha, package, package_sha):
    raw = release_file.read_bytes()
    manifest_raw = (package / "manifest.json").read_bytes()
    if digest(raw) != release_sha or digest(manifest_raw) != package_sha:
        raise ValueError("MANIFEST_DIGEST")
    release, manifest = json.loads(raw), json.loads(manifest_raw)
    if (manifest["release_sha256"] != release_sha or manifest["status"] != "prepared_for_review"
        or manifest["schema_version"] != "knowledge_enrichment_mentions_v2"
        or release["schema_version"] != "document_chunk_release_v1"
        or manifest["provider_calls"] != 0 or manifest["database_writes"] != 0):
        raise ValueError("PACKAGE_SCOPE")
    snapshot_raw = (package / "entity_snapshot.json").read_bytes()
    if digest(snapshot_raw) != manifest["entity_snapshot_sha256"]:
        raise ValueError("SNAPSHOT_DIGEST")
    snapshot = json.loads(snapshot_raw)
    entities = {r["id"]: r for r in snapshot["entities"]}
    if snapshot["schema_version"] != "entity_identity_snapshot_v1" or len(entities) != len(snapshot["entities"]) or len(entities) != manifest["entity_count"]:
        raise ValueError("SNAPSHOT_IDENTITIES")
    forms = identity_forms(entities)
    type_overrides = {}
    type_policy_sha = manifest.get("entity_type_policy_sha256")
    if type_policy_sha is not None:
        type_raw = (package / "entity_type_policy.json").read_bytes()
        if digest(type_raw) != type_policy_sha:
            raise ValueError("TYPE_POLICY_DIGEST")
        type_policy = json.loads(type_raw)
        if type_policy["schema_version"] != "knowledge_entity_type_policy_v1" or type_policy["status"] != "reviewed_for_preparation":
            raise ValueError("TYPE_POLICY_SCOPE")
        type_overrides = {r["entity_id"]: r for r in type_policy["overrides"]}
        if len(type_overrides) != len(type_policy["overrides"]):
            raise ValueError("TYPE_POLICY_DUPLICATES")
        for identifier, override in type_overrides.items():
            entity = entities.get(identifier)
            if (not entity or entity["name"] != override["name"] or entity["type"] != override["expected_type"]
                or override["enrichment_type"] not in {"person", "political_party", "organization", "institution", "company", "context", "industry"}
                or not override["source_url"].startswith("https://") or not override["reason"].strip()):
                raise ValueError("TYPE_POLICY_IDENTITY")
    root = release_file.resolve().parent
    register = {r["source_id"]: r for r in csv.DictReader(io.StringIO(bound(release["register"], release, root).decode("utf-8")))}
    metrics = {"chunks": 0, "with_entities": 0, "with_topics": 0, "with_provinces": 0,
               "ambiguous_mentions": 0, "unclassified_source_chunks": 0}
    spans_checked = 0
    keys = set()
    proposals_digest = hashlib.sha256()
    with (package / "proposals.jsonl").open("rb") as proposals:
        for document in release["documents"]:
            data = bound(document["chunks"], release, root).decode("utf-8")
            chunks = json.loads(data)["chunks"] if document["format"] == "legacy_json" else (json.loads(line) for line in data.splitlines() if line)
            for index, chunk in enumerate(chunks):
                line = next(proposals, b"")
                proposals_digest.update(line)
                row = json.loads(line)
                text = chunk["text"]
                if document["format"] == "legacy_json":
                    scope = {"start_char": 0, "end_char": len(text), "basis": "legacy_source_chunk"}
                else:
                    units = chunk["units"]
                    previous = 0
                    for unit in units:
                        start, end = unit["start_char"], unit["end_char"]
                        if not previous <= start < end <= len(text) or digest(text[start:end].encode("utf-8")) != unit["text_sha256"]:
                            raise ValueError("SOURCE_UNIT_SPAN_OR_HASH")
                        previous = end
                    scope = {"start_char": units[0]["start_char"], "end_char": units[-1]["end_char"], "basis": "prepared_source_units"}
                expected = {"release_sha256": release_sha, "source_id": document["source_id"],
                            "source_identity": document["identity"], "source_sha256": document["source"]["sha256"],
                            "unit_id": f"{document['source_id']}-part-{index // 500 + 1}",
                            "source_chunk_index": index, "chunk_index": index % 500,
                            "content_sha256": digest(text.encode("utf-8")),
                            "page_start": chunk["page_start"], "page_end": chunk["page_end"]}
                expected["content_scope"] = scope
                if any(row.get(key) != value for key, value in expected.items()):
                    raise ValueError("PASSAGE_BINDING")
                if (row["status"] != "prepared_for_review" or row["schema_version"] != manifest["schema_version"]
                    or row["numeric_reliability"] != {"proposed_score": None, "status": "scoring_policy_required"}):
                    raise ValueError("UNREVIEWED_ACCEPTANCE_OR_SCORE")
                key = row["unit_id"], row["chunk_index"]
                if key in keys:
                    raise ValueError("DUPLICATE_CHUNK_IDENTITY")
                keys.add(key)
                if row["entity_snapshot_sha256"] != manifest["entity_snapshot_sha256"] or row["geography_semantics"] != "passage_mentions_not_scope":
                    raise ValueError("IDENTITY_OR_GEOGRAPHY_SCOPE")
                if row.get("entity_type_policy_sha256") != type_policy_sha:
                    raise ValueError("TYPE_POLICY_BINDING")
                for group in row["evidence"].values():
                    for proof in group:
                        check_span(proof, text)
                        if not scope["start_char"] <= proof["start_char"] < proof["end_char"] <= scope["end_char"]:
                            raise ValueError("GENERATED_HEADER_EVIDENCE")
                        spans_checked += 1
                names = []
                typed = {"people_entities": [], "political_party_entities": [], "organization_entities": []}
                for proof in row["evidence"]["entities"]:
                    entity = entities.get(proof["entity_id"])
                    if not entity or entity["name"] != proof["name"] or entity["type"] != proof["type"]:
                        raise ValueError("ENTITY_IDENTITY")
                    words = normalized_words(proof["text"])
                    candidates = forms.get(words, {})
                    short = " " not in words and len(words) <= 4
                    if list(candidates) != [entity["id"]] or not any(
                        basis == proof["basis"] and (not short or name == proof["text"])
                        for name, basis in candidates[entity["id"]]
                    ):
                        raise ValueError("ENTITY_IDENTITY_SURFACE")
                    names.append(entity["name"])
                    override = type_overrides.get(entity["id"])
                    kind = override["enrichment_type"] if override else entity["type"]
                    prefix = text[max(0, proof["start_char"]-160):proof["start_char"]]
                    suffix = text[proof["end_char"]:proof["end_char"]+80]
                    if kind == "person" and (
                        re.search(r"(?:Geography|Municipality|Municipal name)\s*[:=][^|;\n]*$", prefix, re.IGNORECASE)
                        or re.match(r"\s+(?:(?:Local|District|Metropolitan)\s+)?Municipality\b", suffix, re.IGNORECASE)
                    ):
                        raise ValueError("PLACE_NAME_IS_NOT_PERSON_REFERENCE")
                    basis = "reviewed_type_policy" if override else "entity_snapshot"
                    if proof.get("enrichment_type", entity["type"]) != kind or proof.get("type_basis", "entity_snapshot") != basis:
                        raise ValueError("ENRICHMENT_ENTITY_TYPE")
                    if kind == "person":
                        typed["people_entities"].append(entity["name"])
                    elif kind == "political_party":
                        typed["political_party_entities"].append(entity["name"])
                    elif kind in {"institution", "organization", "company"}:
                        typed["organization_entities"].append(entity["name"])
                if row["entities"] != names or len(names) != len(set(names)) or any(row[k] != v for k, v in typed.items()):
                    raise ValueError("ENTITY_TAGS")
                for proof in row["evidence"]["topics"]:
                    words = normalized_words(proof["text"])
                    if words not in {normalized_words(p) for p in manifest["topic_rules"].get(proof["topic"], [])}:
                        raise ValueError("TOPIC_RULE")
                for proof in row["evidence"]["provinces"]:
                    if normalized_words(proof["text"]) != normalized_words(manifest["province_rules"].get(proof["province"], "")):
                        raise ValueError("PROVINCE_RULE")
                    if proof["province"] in {"north_west", "free_state"} and (
                        proof["text"] != manifest["province_rules"][proof["province"]]
                        or re.match(r"\s+of\b", text[proof["end_char"]:], re.IGNORECASE)
                    ):
                        raise ValueError("AMBIGUOUS_PROVINCE")
                for proof in row["ambiguous_entity_mentions"]:
                    check_span(proof, text)
                    if not scope["start_char"] <= proof["start_char"] < proof["end_char"] <= scope["end_char"]:
                        raise ValueError("GENERATED_HEADER_AMBIGUITY")
                    candidates = sorted(forms.get(normalized_words(proof["text"]), {}))
                    if len(candidates) < 2 or proof["candidate_ids"] != candidates:
                        raise ValueError("AMBIGUOUS_IDENTITY")
                    spans_checked += 1
                if row["topic_tags"] != sorted({p["topic"] for p in row["evidence"]["topics"]}) or row["province_tags"] != sorted({p["province"] for p in row["evidence"]["provinces"]}):
                    raise ValueError("TOPIC_OR_PROVINCE_TAGS")
                policy = row["source_classification"]
                check_source_policy(policy, document, register, release["register"]["sha256"])
                metrics["chunks"] += 1
                for label in ["entities", "topics", "provinces"]:
                    metrics["with_" + label] += bool(row["evidence"][label])
                metrics["ambiguous_mentions"] += len(row["ambiguous_entity_mentions"])
                metrics["unclassified_source_chunks"] += policy["source_authority"] is None
        if proposals.read(1):
            raise ValueError("EXTRA_PROPOSALS")
    if (proposals_digest.hexdigest() != manifest["proposal_sha256"] or metrics != manifest["metrics"]
        or metrics["chunks"] != release["chunk_count"]
        or len({d["identity"] for d in release["documents"]}) != manifest["source_identities"]):
        raise ValueError("PROPOSAL_DIGEST_OR_COVERAGE")
    return {"status": "all_proposal_bindings_and_spans_verified", "chunks": metrics["chunks"],
            "source_identities": len({d["identity"] for d in release["documents"]}), "units": len({key[0] for key in keys}),
            "evidence_spans": spans_checked, "metrics": metrics, "proposal_sha256": proposals_digest.hexdigest(),
            "limits": "Checks passage bindings and literal rules; semantic quality review and live publication remain separate."}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--release", type=Path, required=True)
    parser.add_argument("--release-sha256", required=True)
    parser.add_argument("--package", type=Path, required=True)
    parser.add_argument("--package-sha256", required=True)
    args = parser.parse_args()
    try:
        print(json.dumps(verify(args.release, args.release_sha256, args.package, args.package_sha256)))
        return 0
    except (ValueError, OSError, KeyError, TypeError) as error:
        print(f"VERIFICATION_FAILED: {error}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
