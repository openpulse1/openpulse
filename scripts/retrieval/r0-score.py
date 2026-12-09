"""R0 scoring: Hit@5, Hit@10 and MRR@10 per class and mode, plus the right-document rate.
Usage: python3 r0-score.py questions.json run.tsv > report.md"""
import json, sys, collections
qs = {q["id"]: q for q in json.load(open(sys.argv[1]))["questions"]}
first, doc_hit, seen = {}, collections.defaultdict(bool), set()
for line in open(sys.argv[2]):
    p = line.rstrip("\n").split("\t")
    if len(p) != 6: continue
    qid, mode, rank, _title, rel, docm = p[0], p[1], int(p[2]), p[3], p[4] == "1", p[5] == "1"
    seen.add((qid, mode))
    if rel and (qid, mode) not in first: first[(qid, mode)] = rank
    if docm and rank <= 10: doc_hit[(qid, mode)] = True
modes = sorted({m for _, m in seen})
classes = sorted({q["class"] for q in qs.values()})
print("| class | n | " + " | ".join(f"{m} Hit@5 | {m} Hit@10 | {m} MRR | {m} right doc@10" for m in modes) + " |")
print("|---|---|" + "---|" * (4 * len(modes)))
for c in classes + ["ALL"]:
    ids = [i for i, q in qs.items() if c == "ALL" or q["class"] == c]
    cells = []
    for m in modes:
        r = [first.get((i, m)) for i in ids]
        cells += [f"{sum(1 for x in r if x and x <= 5)/len(ids):.2f}", f"{sum(1 for x in r if x)/len(ids):.2f}",
                  f"{sum(1/x for x in r if x)/len(ids):.2f}", f"{sum(doc_hit[(i, m)] for i in ids)/len(ids):.2f}"]
    print(f"| {c} | {len(ids)} | " + " | ".join(cells) + " |")
missing = [i for i in qs for m in modes if (i, m) not in seen]
print(f"\nquestions with no rows returned: {sorted(set(missing))}")
