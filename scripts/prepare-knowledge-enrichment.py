#!/usr/bin/env python3
"""Prepare evidence-bound enrichment for a frozen document release, without network or database access."""

import argparse
import csv
import hashlib
import io
import json
from pathlib import Path
import re
import sys
import unicodedata


VERSION = "knowledge_enrichment_mentions_v2"
WORD = re.compile(r"[^\W_]+", re.UNICODE)
# These labels describe mentions in the passage, not policy scope or findings.
TOPICS = {
    "elections": ["election", "elections", "electoral", "ballot", "ballots", "voter turnout"],
    "political_party_funding": ["political party funding", "party funding", "party donations"],
    "water_and_sanitation": ["water supply", "drinking water", "water infrastructure", "sanitation", "sewerage", "sewage", "wastewater"],
    "electricity_and_energy": ["electricity", "load shedding", "loadshedding", "renewable energy", "energy supply"],
    "local_government": ["municipality", "municipalities", "municipal council", "municipal councils", "local government"],
    "public_finance": ["national treasury", "public finance", "public expenditure", "fiscal", "budget", "budgets"],
    "corruption_and_procurement": ["corruption", "state capture", "public procurement", "tender fraud", "bribery"],
    "policing_and_criminal_justice": ["police", "policing", "criminal justice", "prosecution", "prosecutions"],
    "employment_and_labour": ["unemployment", "employment", "labour market", "labor market", "labour force", "labor force"],
    "health": ["healthcare", "health care", "public health", "department of health", "hospital", "hospitals", "clinic", "clinics"],
    "education": ["education", "school", "schools", "university", "universities"],
    "housing_and_land": ["housing", "human settlements", "land reform", "land restitution"],
    "transport": ["public transport", "railway", "railways", "road infrastructure", "commuter rail"],
    "migration": ["immigration", "migration", "asylum", "refugee", "refugees", "border management"],
    "social_protection": ["social grant", "social grants", "social protection", "social security"],
    "constitutional_governance": ["constitution", "constitutional", "parliament", "parliamentary", "separation of powers"],
    "demographics": ["census", "population", "household", "households"],
    "environment": ["climate change", "environmental protection", "biodiversity", "air pollution"],
}
PROVINCES = {
    "eastern_cape": "Eastern Cape", "free_state": "Free State", "gauteng": "Gauteng",
    "kwazulu_natal": "KwaZulu Natal", "limpopo": "Limpopo", "mpumalanga": "Mpumalanga",
    "northern_cape": "Northern Cape", "north_west": "North West", "western_cape": "Western Cape",
}


def sha(data):
    return hashlib.sha256(data).hexdigest()


def normal(value):
    value = unicodedata.normalize("NFKC", value).lower()
    return " ".join("".join(c if c.isalnum() else " " for c in value).split())


def phrase_index(rules):
    index = {}
    for label, phrases in rules.items():
        for phrase in phrases:
            tokens = tuple(normal(phrase).split())
            index.setdefault(tokens[0], []).append((label, tokens, phrase))
    return index


TOPIC_MATCHERS = phrase_index(TOPICS)
PROVINCE_MATCHERS = phrase_index({code: [name] for code, name in PROVINCES.items()})


def entity_matchers(entities, type_policy=None):
    if not entities:
        raise ValueError("EMPTY_ENTITY_SNAPSHOT")
    ids = set()
    forms = {}
    overrides = {}
    if type_policy is not None:
        if type_policy["schema_version"] != "knowledge_entity_type_policy_v1" or type_policy["status"] != "reviewed_for_preparation":
            raise ValueError("INVALID_ENTITY_TYPE_POLICY")
        overrides = {r["entity_id"]: r for r in type_policy["overrides"]}
        if len(overrides) != len(type_policy["overrides"]):
            raise ValueError("DUPLICATE_TYPE_OVERRIDE")
    for entity in entities:
        if entity["id"] in ids or not entity["name"].strip():
            raise ValueError("INVALID_ENTITY_SNAPSHOT")
        ids.add(entity["id"])
        override = overrides.get(entity["id"])
        if override is not None and (override["name"] != entity["name"] or override["expected_type"] != entity["type"]
            or override["enrichment_type"] not in {"person", "political_party", "organization", "institution", "company", "industry", "context"}
            or not override["source_url"].startswith("https://") or not override["reason"].strip()):
            raise ValueError("TYPE_POLICY_IDENTITY_MISMATCH")
        entity = {**entity, "enrichment_type": override["enrichment_type"] if override else entity["type"],
                  "type_basis": "reviewed_type_policy" if override else "entity_snapshot"}
        metadata = entity.get("metadata") or {}
        aliases = metadata.get("aliases") or []
        if isinstance(aliases, str):
            aliases = [aliases]
        if metadata.get("alias"):
            aliases = [*aliases, metadata["alias"]]
        names = [(entity["name"], "canonical_name"), *[(a, "stored_identity_alias") for a in aliases if isinstance(a, str)]]
        # Parenthesised abbreviations are explicitly part of the canonical display name.
        acronym = re.search(r"\(([A-Z][A-Z0-9+]{1,9})\)$", entity["name"])
        if acronym:
            names.extend([(entity["name"][:acronym.start()].strip(), "canonical_display_name"),
                          (acronym[1], "canonical_display_acronym")])
        for name, basis in names:
            key = normal(name)
            # A single person's given name or surname cannot establish identity.
            if not key or (entity["type"] == "person" and len(key.split()) < 2):
                continue
            form = forms.setdefault(key, {"entities": {}, "original": name, "basis": basis,
                                         "first_token": key.split()[0]})
            form["entities"][entity["id"]] = entity
    if not set(overrides).issubset(ids):
        raise ValueError("UNKNOWN_TYPE_POLICY_IDENTITY")
    matchers = {}
    for key, form in sorted(forms.items(), key=lambda item: (-len(item[0]), item[0])):
        # Short identity forms require their stored case (DA versus the ordinary word da).
        form["short"] = " " not in key and len(key) <= 4
        form["tokens"] = tuple(key.split())
        matchers.setdefault(form["tokens"][0], []).append(form)
    return matchers


def evidence(text, spans, index, length):
    start, end = spans[index].start(), spans[index + length - 1].end()
    return {"start_char": start, "end_char": end, "text": text[start:end]}


def place_name_context(text, start, end):
    # A municipality named after a person does not establish a reference to them.
    prefix, suffix = text[max(0, start - 160):start], text[end:end + 80]
    return bool(re.search(r"(?:Geography|Municipality|Municipal name)\s*[:=][^|;\n]*$", prefix, re.IGNORECASE)
                or re.match(r"\s+(?:(?:Local|District|Metropolitan)\s+)?Municipality\b", suffix, re.IGNORECASE))


def enrich(text, matchers, start=0, end=None):
    found = {}
    ambiguous, topics, provinces = {}, {}, {}
    spans = list(WORD.finditer(text, start, len(text) if end is None else end))
    tokens = tuple(normal(span[0]) for span in spans)
    by_first = matchers or {}
    for index, token in enumerate(tokens):
        for form in by_first.get(token, []):
            needle = form["tokens"]
            if tokens[index:index + len(needle)] != needle:
                continue
            proof = evidence(text, spans, index, len(needle))
            if form["short"] and proof["text"] != form["original"]:
                continue
            candidates = list(form["entities"].values())
            if len(candidates) != 1:
                ambiguous.setdefault(needle, {"candidate_ids": sorted(e["id"] for e in candidates), **proof})
                continue
            entity = candidates[0]
            if entity["enrichment_type"] == "person" and place_name_context(text, proof["start_char"], proof["end_char"]):
                continue
            found.setdefault(entity["id"], {"entity_id": entity["id"], "name": entity["name"], "type": entity["type"],
                                           "enrichment_type": entity["enrichment_type"], "type_basis": entity["type_basis"],
                                           "basis": form["basis"], **proof})
        for topic, needle, _phrase in TOPIC_MATCHERS.get(token, []):
            if topic not in topics and tokens[index:index + len(needle)] == needle:
                topics[topic] = {"topic": topic, **evidence(text, spans, index, len(needle))}
        for code, needle, name in PROVINCE_MATCHERS.get(token, []):
            if code in provinces or tokens[index:index + len(needle)] != needle:
                continue
            proof = evidence(text, spans, index, len(needle))
            # Avoid ordinary directional language and an uncapitalised generic "free state".
            if code in {"north_west", "free_state"} and (
                proof["text"] != name or re.match(r"\s+of\b", text[proof["end_char"]:], re.IGNORECASE)
            ):
                continue
            provinces[code] = {"province": code, **proof}
    topic_evidence = list(topics.values())
    province_evidence = list(provinces.values())
    entities = sorted(found.values(), key=lambda e: e["entity_id"])
    return {
        "entities": [e["name"] for e in entities],
        "people_entities": [e["name"] for e in entities if e["enrichment_type"] == "person"],
        "political_party_entities": [e["name"] for e in entities if e["enrichment_type"] == "political_party"],
        "organization_entities": [e["name"] for e in entities if e["enrichment_type"] in {"organization", "institution", "company"}],
        "topic_tags": sorted(e["topic"] for e in topic_evidence),
        "province_tags": sorted(e["province"] for e in province_evidence),
        "evidence": {"entities": entities, "topics": topic_evidence, "provinces": province_evidence},
        "ambiguous_entity_mentions": list(ambiguous.values()),
    }


def bound_bytes(manifest, root, ref):
    binding = manifest["artifacts"].get(ref["path"])
    if not binding or binding["sha256"] != ref["sha256"] or Path(binding["path"]).is_absolute():
        raise ValueError("UNBOUND_ARTIFACT")
    path = (root / binding["path"]).resolve()
    if not path.is_relative_to(root):
        raise ValueError("ARTIFACT_PATH_ESCAPE")
    raw = path.read_bytes()
    if sha(raw) != binding["sha256"]:
        raise ValueError("ARTIFACT_HASH_MISMATCH")
    return raw


def source_scope(chunk, document):
    text = chunk["text"]
    if document["format"] == "legacy_json":
        return {"start_char": 0, "end_char": len(text), "basis": "legacy_source_chunk"}
    units = chunk["units"]
    if not units:
        raise ValueError("EMPTY_SOURCE_UNITS")
    previous = 0
    for unit in units:
        start, end = unit["start_char"], unit["end_char"]
        if not isinstance(start, int) or not isinstance(end, int) or not previous <= start < end <= len(text):
            raise ValueError("INVALID_SOURCE_UNIT_SPAN")
        if sha(text[start:end].encode("utf-8")) != unit["text_sha256"]:
            raise ValueError("SOURCE_UNIT_HASH_MISMATCH")
        previous = end
    return {"start_char": units[0]["start_char"], "end_char": units[-1]["end_char"], "basis": "prepared_source_units"}


def classify_source(document, register, by_id, register_sha):
    source_row = by_id.get(document["identity"])
    basis = "frozen_source_register"
    policy_rows = [source_row] if source_row else []
    if source_row is None:
        # Expand only these explicit issuer names, never a directory or source title.
        issuer_aliases = {"electoral commission of south africa": "iec", "iec": "iec",
                          "statistics south africa": "statssa", "statssa": "statssa"}
        issuer = issuer_aliases.get(document.get("publisher", "").lower())
        policy_rows = [row for row in register if issuer is not None
                       and issuer_aliases.get(row.get("publisher", "").lower()) == issuer
                       and row.get("document_class") == document.get("document_class")]
        classifications = {(row["source_authority"], row["factual_reliability"]) for row in policy_rows}
        if len(classifications) == 1:
            source_row = policy_rows[0]
            basis = "frozen_register_issuer_and_document_class"
    if source_row is None:
        return {"source_authority": None, "factual_reliability": None, "basis": "review_required"}
    return {"source_authority": source_row["source_authority"], "factual_reliability": source_row["factual_reliability"],
            "basis": basis, "register_sha256": register_sha,
            "policy_source_ids": sorted(row["source_id"] for row in policy_rows)}


def prepare(release_path, release_sha, entity_path, entity_sha, output, type_policy_path=None, type_policy_sha=None):
    implementation_sha = sha(Path(__file__).read_bytes())
    raw = release_path.read_bytes()
    if sha(raw) != release_sha:
        raise ValueError("RELEASE_HASH_MISMATCH")
    manifest = json.loads(raw)
    if manifest["schema_version"] != "document_chunk_release_v1":
        raise ValueError("INVALID_RELEASE_SCHEMA")
    snapshot = entity_path.read_bytes()
    if sha(snapshot) != entity_sha:
        raise ValueError("ENTITY_SNAPSHOT_HASH_MISMATCH")
    entity_data = json.loads(snapshot)
    if entity_data["schema_version"] != "entity_identity_snapshot_v1":
        raise ValueError("INVALID_ENTITY_SCHEMA")
    type_policy_raw = type_policy_path.read_bytes() if type_policy_path else None
    if bool(type_policy_path) != bool(type_policy_sha) or (type_policy_raw is not None and sha(type_policy_raw) != type_policy_sha):
        raise ValueError("TYPE_POLICY_HASH_MISMATCH")
    matchers = entity_matchers(entity_data["entities"], json.loads(type_policy_raw) if type_policy_raw is not None else None)
    root = release_path.resolve().parent
    register = list(csv.DictReader(io.StringIO(bound_bytes(manifest, root, manifest["register"]).decode("utf-8"))))
    by_id = {r["source_id"]: r for r in register}
    if len(by_id) != len(register) or sorted(by_id) != sorted(manifest["registered_source_ids"]):
        raise ValueError("REGISTER_COVERAGE_MISMATCH")
    documents = manifest["documents"]
    identities = {d["identity"] for d in documents}
    if not set(by_id).issubset(identities) or len(identities) != manifest["source_count"]:
        raise ValueError("SOURCE_COVERAGE_MISMATCH")
    metrics = {"chunks": 0, "with_entities": 0, "with_topics": 0, "with_provinces": 0,
               "ambiguous_mentions": 0, "unclassified_source_chunks": 0}
    output.mkdir(parents=True, exist_ok=False)
    draft = output / "proposals.jsonl.tmp"
    try:
        with draft.open("w", encoding="utf-8") as stream:
            for document in documents:
                data = bound_bytes(manifest, root, document["chunks"]).decode("utf-8")
                chunks = json.loads(data)["chunks"] if document["format"] == "legacy_json" else [json.loads(line) for line in data.splitlines() if line]
                if len(chunks) != document["chunk_count"]:
                    raise ValueError("CHUNK_COUNT_MISMATCH")
                source_classification = classify_source(document, register, by_id, manifest["register"]["sha256"])
                for index, chunk in enumerate(chunks):
                    text = chunk["text"]
                    expected = chunk.get("text_sha256", chunk.get("sha256"))
                    if sha(text.encode("utf-8")) != expected:
                        raise ValueError("CHUNK_HASH_MISMATCH")
                    if not 1 <= chunk["page_start"] <= chunk["page_end"] <= document["source"]["pages"]:
                        raise ValueError("INVALID_PHYSICAL_PAGE")
                    if document["format"] == "legacy_json":
                        if chunk["index"] != index:
                            raise ValueError("CHUNK_ORDER_MISMATCH")
                    elif chunk["source_id"] != document["source_id"] or chunk["source_sha256"] != document["source"]["sha256"]:
                        raise ValueError("CHUNK_SOURCE_MISMATCH")
                    scope = source_scope(chunk, document)
                    tags = enrich(text, matchers, scope["start_char"], scope["end_char"])
                    proposal = {"schema_version": VERSION, "status": "prepared_for_review", "release_sha256": release_sha,
                                "entity_type_policy_sha256": type_policy_sha,
                                "entity_snapshot_sha256": entity_sha, "source_id": document["source_id"],
                                "source_identity": document["identity"], "source_sha256": document["source"]["sha256"],
                                "unit_id": f"{document['source_id']}-part-{index // 500 + 1}", "chunk_index": index % 500,
                                "source_chunk_index": index, "content_sha256": expected,
                                "page_start": chunk["page_start"], "page_end": chunk["page_end"],
                                "content_scope": scope,
                                "source_classification": source_classification,
                                "numeric_reliability": {"proposed_score": None, "status": "scoring_policy_required"},
                                "geography_semantics": "passage_mentions_not_scope", **tags}
                    stream.write(json.dumps(proposal, ensure_ascii=False, sort_keys=True, separators=(",", ":")) + "\n")
                    metrics["chunks"] += 1
                    for field in ["entities", "topics", "provinces"]:
                        metrics["with_" + field] += bool(tags["evidence"][field])
                    metrics["ambiguous_mentions"] += len(tags["ambiguous_entity_mentions"])
                    metrics["unclassified_source_chunks"] += source_classification["source_authority"] is None
        if metrics["chunks"] != manifest["chunk_count"]:
            raise ValueError("RELEASE_CHUNK_COUNT_MISMATCH")
        proposals = output / "proposals.jsonl"
        draft.rename(proposals)
        digest = hashlib.sha256()
        with proposals.open("rb") as stream:
            for block in iter(lambda: stream.read(1024 * 1024), b""):
                digest.update(block)
        summary = {"schema_version": VERSION, "status": "prepared_for_review", "release_sha256": release_sha,
                   "entity_snapshot_sha256": entity_sha, "source_identities": len(identities), "entity_count": len(entity_data["entities"]),
                   "entity_type_policy_sha256": type_policy_sha,
                   "implementation_sha256": implementation_sha,
                   "proposal_sha256": digest.hexdigest(), "provider_calls": 0, "database_writes": 0,
                   "topic_rules": TOPICS, "province_rules": PROVINCES, "metrics": metrics,
                   "limits": ["Known identities only; unknown and ambiguous entities require review.",
                              "Generated citation headers are excluded using the bound source-unit spans.",
                              "Topics and geography describe literal passage mentions, not document applicability.",
                              "Numeric reliability requires a reviewed scoring policy; no score is inferred.",
                              "Preparation does not grant publication or classification acceptance."]}
        (output / "entity_snapshot.json").write_bytes(snapshot)
        if type_policy_raw is not None:
            (output / "entity_type_policy.json").write_bytes(type_policy_raw)
        (output / "manifest.json").write_text(json.dumps(summary, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        return summary
    except BaseException:
        for name in ["proposals.jsonl.tmp", "proposals.jsonl", "manifest.json", "entity_snapshot.json", "entity_type_policy.json"]:
            (output / name).unlink(missing_ok=True)
        output.rmdir()
        raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--release", type=Path, required=True)
    parser.add_argument("--release-sha256", required=True)
    parser.add_argument("--entity-snapshot", type=Path, required=True)
    parser.add_argument("--entity-snapshot-sha256", required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--type-policy", type=Path)
    parser.add_argument("--type-policy-sha256")
    args = parser.parse_args()
    try:
        result = prepare(args.release, args.release_sha256, args.entity_snapshot, args.entity_snapshot_sha256, args.output,
                         args.type_policy, args.type_policy_sha256)
        print(json.dumps({k: result[k] for k in ["status", "source_identities", "metrics", "proposal_sha256", "provider_calls", "database_writes"]}))
        return 0
    except (ValueError, OSError, KeyError, TypeError) as error:
        print(f"PREPARATION_FAILED: {error}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
