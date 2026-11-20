#!/usr/bin/env python3
"""Compare complete ESLint reports without treating line drift as new findings."""

import argparse
from collections import Counter, defaultdict
import hashlib
import json
from pathlib import Path


def read_report(path, repository):
    payload = path.read_bytes()
    source = json.loads(payload)
    findings = Counter()
    lines = defaultdict(list)
    groups = Counter()
    for file_result in source:
        file_path = Path(file_result["filePath"])
        try:
            name = str(file_path.relative_to(repository))
        except ValueError:
            name = str(file_path)
        for message in file_result["messages"]:
            severity = message.get("severity", 0)
            if severity not in (1, 2):
                continue
            rule = message.get("ruleId") or "fatal-parser"
            key = (name, rule, message["message"], severity)
            findings[key] += 1
            groups[(name, rule, severity)] += 1
            lines[key].append(message.get("line"))
    return {
        "path": str(path),
        "sha256": hashlib.sha256(payload).hexdigest(),
        "files": len(source),
        "errors": sum(file_result["errorCount"] for file_result in source),
        "warnings": sum(file_result["warningCount"] for file_result in source),
        "findings": findings,
        "lines": lines,
        "groups": groups,
    }


def serialize_findings(counter, before, after):
    return [
        {
            "file": key[0],
            "rule": key[1],
            "message": key[2],
            "severity": key[3],
            "count": count,
            "baselineLines": before["lines"].get(key, []),
            "currentLines": after["lines"].get(key, []),
        }
        for key, count in sorted(counter.items())
    ]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("baseline", type=Path)
    parser.add_argument("current", type=Path)
    parser.add_argument("--repository", type=Path, default=Path.cwd())
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--report", required=True, type=Path)
    args = parser.parse_args()
    repository = args.repository.resolve()
    before = read_report(args.baseline, repository)
    after = read_report(args.current, repository)
    unchanged = before["findings"] & after["findings"]
    introduced = after["findings"] - before["findings"]
    resolved = before["findings"] - after["findings"]
    rows = []
    for key in sorted(before["groups"].keys() | after["groups"].keys()):
        old_count, new_count = before["groups"][key], after["groups"][key]
        rows.append({
            "file": key[0], "rule": key[1], "severity": key[2],
            "baseline": old_count, "current": new_count,
            "delta": new_count - old_count,
        })
    report = {
        "fingerprint": ["file", "rule", "message", "severity"],
        "lineDriftIsNewFinding": False,
        "baseline": {key: before[key] for key in ("path", "sha256", "files", "errors", "warnings")},
        "current": {key: after[key] for key in ("path", "sha256", "files", "errors", "warnings")},
        "unchanged": serialize_findings(unchanged, before, after),
        "introduced": serialize_findings(introduced, before, after),
        "resolved": serialize_findings(resolved, before, after),
        "perFilePerRule": rows,
        "newErrors": sum(count for key, count in introduced.items() if key[3] == 2),
        "resolvedErrors": sum(count for key, count in resolved.items() if key[3] == 2),
        "unchangedErrors": sum(count for key, count in unchanged.items() if key[3] == 2),
    }
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(report, indent=2) + "\n")
    text = [
        "# Full lint attribution", "",
        "Task 1 remains PARTIAL. Full lint remains FAILED, with no exception.", "",
        f"Baseline: {before['errors']} errors / {before['warnings']} warnings in {before['files']} files.",
        f"Current: {after['errors']} errors / {after['warnings']} warnings in {after['files']} files.",
        f"Errors: {report['unchangedErrors']} unchanged, {report['newErrors']} introduced, {report['resolvedErrors']} resolved.", "",
        "Fingerprint: file, rule, message and severity. Line drift is recorded and does not create a new finding.", "",
        "| File | Rule | Severity | Baseline | Current | Delta |",
        "| --- | --- | --- | ---: | ---: | ---: |",
    ]
    for row in rows:
        if row["severity"] == 2 or row["delta"]:
            severity = "error" if row["severity"] == 2 else "warning"
            text.append(f"| `{row['file']}` | `{row['rule']}` | {severity} | {row['baseline']} | {row['current']} | {row['delta']:+d} |")
    for label in ("introduced", "resolved"):
        text.extend(["", f"{label.capitalize()} findings:", ""])
        entries = report[label]
        if not entries:
            text.append("None.")
        for entry in entries:
            text.append(f"- `{entry['file']}` / `{entry['rule']}` ({entry['count']}): {entry['message']}")
    args.report.write_text("\n".join(text) + "\n")
    print(json.dumps({
        "baselineErrors": before["errors"], "currentErrors": after["errors"],
        "baselineWarnings": before["warnings"], "currentWarnings": after["warnings"],
        "unchangedErrors": report["unchangedErrors"], "newErrors": report["newErrors"],
        "resolvedErrors": report["resolvedErrors"],
        "output": str(args.output), "report": str(args.report),
    }, indent=2))
    return 1 if report["newErrors"] else 0


if __name__ == "__main__":
    raise SystemExit(main())
