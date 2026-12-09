"""R0 noise floor: for reranker probabilities, keep a question's candidates (top `pool`, at most
10 after reranking) whose p is at or above a threshold. Reports, per threshold, the share of
questions that keep a correct chunk, the average chunks kept, and the share of kept chunks that
are correct.
Usage: python3 r0-threshold.py rerank.jsonl pool"""
import collections, json, sys
rows = collections.defaultdict(list)
for l in open(sys.argv[1]):
    r = json.loads(l)
    if r["rank"] <= int(sys.argv[2]) and r["p"] is not None: rows[r["qid"]].append(r)
n = len(rows)
print("| floor | keeps a correct chunk | chunks kept per question | correct share of kept |")
print("|---|---|---|---|")
for t in (0.0, 0.1, 0.2, 0.3, 0.5, 0.7):
    keep_rel = kept = kept_rel = 0
    for rs in rows.values():
        top = sorted(rs, key=lambda r: (-r["p"], r["rank"]))[:10]
        k = [r for r in top if r["p"] >= t]
        kept += len(k); kept_rel += sum(r["rel"] for r in k); keep_rel += any(r["rel"] for r in k)
    print(f"| {t:.1f} | {keep_rel/n:.2f} | {kept/n:.1f} | {kept_rel/max(kept,1):.2f} |")
