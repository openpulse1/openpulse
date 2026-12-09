"""R0 rerank scoring. Input rows: qid, rank (search order), rel, p (reranker probability).
For each named variant it orders a question's candidates and reports Hit@5, Hit@10 and MRR@10
per class; a question with no candidates scores zero.
Usage: python3 r0-score-rerank.py questions.json name=file.jsonl:pool:order [...]
order is 'search' (original rank) or 'rerank' (probability, ties by rank)."""
import collections, json, sys
qs = {q["id"]: q["class"] for q in json.load(open(sys.argv[1]))["questions"]}
variants = []
for spec in sys.argv[2:]:
    name, rest = spec.split("=", 1)
    path, pool, order = rest.rsplit(":", 2)
    rows = collections.defaultdict(list)
    for l in open(path):
        r = json.loads(l)
        if r["rank"] <= int(pool): rows[r["qid"]].append(r)
    first = {}
    for qid, rs in rows.items():
        rs.sort(key=(lambda r: r["rank"]) if order == "search" else (lambda r: (-(r["p"] or 0), r["rank"])))
        first[qid] = next((i + 1 for i, r in enumerate(rs[:10]) if r["rel"]), None)
    variants.append((name, first))
classes = sorted(set(qs.values())) + ["ALL"]
print("| class | n | " + " | ".join(f"{n} H@5 | {n} H@10 | {n} MRR" for n, _ in variants) + " |")
print("|---|---|" + "---|" * (3 * len(variants)))
for c in classes:
    ids = [i for i, k in qs.items() if c in ("ALL", k)]
    cells = []
    for _, f in variants:
        r = [f.get(i) for i in ids]
        cells += [f"{sum(1 for x in r if x and x <= 5)/len(ids):.2f}", f"{sum(1 for x in r if x)/len(ids):.2f}",
                  f"{sum(1/x for x in r if x)/len(ids):.2f}"]
    print(f"| {c} | {len(ids)} | " + " | ".join(cells) + " |")
