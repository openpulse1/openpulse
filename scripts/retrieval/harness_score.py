"""Local adapter for the frozen R0 rule and table. Read one private JSON request on stdin."""
import json
import re
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from r0_relevance import _prefix, relevant


def table(questions, tsv):
    with tempfile.TemporaryDirectory() as folder:
        qpath, path = Path(folder, "questions.json"), Path(folder, "run.tsv")
        qpath.write_text(json.dumps({"questions": questions}), encoding="utf8")
        path.write_text(tsv, encoding="utf8")
        return subprocess.check_output(
            [sys.executable, "-IB", HERE / "r0-score.py", qpath, path], text=True)


def score(questions, modes):
    scored = [q for q in questions if q["class"] != "no_answer"]
    labels = sorted({q["class"] for q in scored})
    summary, lines, negatives = {}, [], []
    for mode, rows in modes.items():
        groups = {q["id"]: [] for q in questions}
        for row in rows:
            groups[row["id"]].append(row)
        stats = {c: dict(n=0, hits5=0, hits10=0, rightDoc10=0, reciprocalUnits=0)
                 for c in labels + ["ALL"]}
        for q in questions:
            hits = groups[q["id"]]
            if len(hits) > 10:
                raise ValueError("unexpected rank")
            if q["class"] == "no_answer":
                negatives.append(dict(id=q["id"], mode=mode, topScore=hits[0]["score"] if hits else None,
                                      titles=[h["title"] for h in hits[:5]]))
                continue
            first, found = 0, False
            for rank, h in enumerate(hits, 1):
                rel = relevant(q, h["title"], h["content"])
                doc = bool(_prefix(q["document"]).match(h["title"]))
                title = re.sub(r"[\t\r\n]", " ", h["title"][:60])
                lines.append(f"{q['id']}\t{mode}\t{rank}\t{title}\t{int(rel)}\t{int(doc)}\n")
                if rel and not first:
                    first = rank
                found |= doc
            for c in (q["class"], "ALL"):
                s = stats[c]
                s["n"] += 1
                s["hits5"] += int(0 < first <= 5)
                s["hits10"] += int(bool(first))
                s["rightDoc10"] += int(found)
                # LCM(1..10) avoids rounding at the comparison boundaries.
                s["reciprocalUnits"] += 2520 // first if first else 0
        for s in stats.values():
            s["hit5"] = s["hits5"] / s["n"] if s["n"] else None
            s["mrr"] = s["reciprocalUnits"] / (2520 * s["n"]) if s["n"] else None
        summary[mode] = stats
    tsv = "".join(lines)
    report = table(scored, tsv) if scored else "No answerable questions.\n"
    for mode, stats in summary.items():
        if scored and not any(line.split("\t")[1] == mode for line in lines):
            report += f"\n{mode} returned no rows. All {stats['ALL']['n']} answerable questions missed.\n"
    if negatives:
        report += "\n## no_answer · excluded from scoring\n\n"
        for r in negatives:
            report += "    " + json.dumps(r, ensure_ascii=False) + "\n"
    return dict(tsv=tsv, report=report, modes=summary, no_answer=negatives)


data = json.load(sys.stdin)
if sys.argv[1] == "validate":
    for question in data:
        if "answer_regex" in question:
            re.compile(question["answer_regex"], re.I)
else:
    print(json.dumps(score(**data)))
