#!/usr/bin/env python3
"""Render guarded per-run metadata commands offline. This command never executes SQL."""
import argparse
import hashlib
import importlib.util
import json
from pathlib import Path
import re
import shutil
import sys
import uuid


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def prepare(release, release_sha, package, package_sha, journal, journal_sha, migration, migration_sha, output):
    if digest(journal.read_bytes()) != journal_sha or digest(migration.read_bytes()) != migration_sha:
        raise ValueError("APPLICATION_INPUT_HASH")
    verifier_path = Path(__file__).with_name("verify-knowledge-enrichment.py")
    spec = importlib.util.spec_from_file_location("independent_verifier", verifier_path)
    verifier = importlib.util.module_from_spec(spec); spec.loader.exec_module(verifier)
    checked = verifier.verify(release, release_sha, package, package_sha)
    runs = {}
    for line in journal.read_text().splitlines():
        row = json.loads(line)
        if row.get("status") != "verified_promoted" or row.get("release_sha256") != release_sha:
            continue
        if row["unit"] in runs or str(uuid.UUID(row["run_id"])) != row["run_id"]:
            raise ValueError("AMBIGUOUS_VERIFIED_RUN")
        # Reconciled lost responses have a shorter promotion receipt; the verified
        # top-level run and target readback remain authoritative in those records.
        if (row["promotion"].get("run_id", row["run_id"]) != row["run_id"]
            or row["promotion"].get("chunks", row["chunks"]) != row["chunks"]
            or row["promotion"].get("promoted") is not True or row["target"]["rows"] != row["chunks"]):
            raise ValueError("INVALID_VERIFIED_PROMOTION")
        runs[row["unit"]] = row
    grouped = {}
    with (package / "proposals.jsonl").open(encoding="utf-8") as proposals:
        for line in proposals:
            row = json.loads(line)
            row["package_sha256"] = package_sha
            grouped.setdefault(row["unit_id"], []).append(row)
    if set(grouped) != set(runs) or len({r["run_id"] for r in runs.values()}) != len(runs):
        raise ValueError("APPLICATION_RUN_COVERAGE")
    for unit, rows in grouped.items():
        if (not re.fullmatch(r"[A-Za-z0-9_-]+", unit) or len(rows) != runs[unit]["chunks"]
            or [r["chunk_index"] for r in rows] != list(range(len(rows)))
            or any(r["source_identity"] != runs[unit]["identity"] for r in rows)):
            raise ValueError("APPLICATION_UNIT_BINDING")
    output.mkdir(parents=True, exist_ok=False)
    try:
        commands = []
        for unit, rows in grouped.items():
            payload = json.dumps(rows, ensure_ascii=False, separators=(",", ":"))
            marker = "$knowledge_enrichment$"
            if marker in payload:
                raise ValueError("SQL_LITERAL_DELIMITER")
            sql = ("-- Prepared for review; production application requires separate authorization.\n"
                   "begin;\nset local role service_role;\n"
                   f"select public.apply_knowledge_enrichment('{runs[unit]['run_id']}','{package_sha}',{marker}{payload}{marker}::jsonb);\ncommit;\n")
            file = output / f"{unit}.sql"
            file.write_text(sql, encoding="utf-8")
            commands.append({"unit_id": unit, "run_id": runs[unit]["run_id"], "chunks": len(rows),
                             "sql_file": file.name, "sha256": digest(file.read_bytes())})
        (output / "verification.json").write_text(json.dumps(checked, indent=2)+"\n")
        result = {"schema_version": "knowledge_enrichment_application_v1", "status": "prepared_for_review", "approval": "pending",
                  "release_sha256": release_sha, "package_sha256": package_sha, "journal_sha256": journal_sha,
                  "migration": {"path": str(migration), "sha256": migration_sha},
                  "implementation_sha256": digest(Path(__file__).read_bytes()), "verifier_sha256": digest(verifier_path.read_bytes()),
                  "units": commands, "chunks": sum(u["chunks"] for u in commands), "database_writes": 0, "provider_calls": 0,
                  "limits": ["Apply only the named migration after authorization, never a blanket migration push.",
                             "Each unit is atomic and idempotent; independently read back metadata and preserved source fields.",
                             "Commands change mention arrays, enrichment provenance and derived FTS; numeric reliability and classification remain unchanged."]}
        (output / "manifest.json").write_text(json.dumps(result, indent=2)+"\n")
        return result
    except BaseException:
        shutil.rmtree(output)
        raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ["release", "package", "journal", "migration", "output"]:
        parser.add_argument("--"+name, type=Path, required=True)
    for name in ["release", "package", "journal", "migration"]:
        parser.add_argument("--"+name+"-sha256", required=True)
    args = parser.parse_args()
    try:
        result = prepare(args.release,args.release_sha256,args.package,args.package_sha256,args.journal,args.journal_sha256,
                         args.migration,args.migration_sha256,args.output)
        print(json.dumps({"status": result["status"], "approval": result["approval"], "units": len(result["units"]),
                          "chunks": result["chunks"], "database_writes": 0, "provider_calls": 0}))
        return 0
    except (ValueError, OSError, KeyError, TypeError) as error:
        print(f"APPLICATION_PREPARATION_FAILED: {error}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
