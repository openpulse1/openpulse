"""R0 reranker combinations, offline, from score files over the same candidates (no new calls).
  rrf A B          reciprocal-rank fusion of A's and B's orders (k=60)
  mean A B         mean of A's and B's probabilities
  cascade A B N    A keeps its top N, then B orders those N
Writes rows {qid, id, rank, rel, p} where p orders the result (higher first).
Usage: python3 r0-combine.py MODE A.jsonl B.jsonl [N] out.jsonl"""
import collections, json, sys
mode, a_path, b_path = sys.argv[1:4]
n = int(sys.argv[4]) if mode == "cascade" else None
out = sys.argv[-1]
def load(p):
    d = collections.defaultdict(dict)
    for l in open(p):
        r = json.loads(l); d[r["qid"]][r["id"]] = r
    return d
A, B = load(a_path), load(b_path)
def order(rows):
    return {r["id"]: i for i, r in enumerate(sorted(rows, key=lambda r: (-(r["p"] or 0), r["rank"])), 1)}
with open(out, "w") as f:
    for qid in A:
        ids = [i for i in A[qid] if i in B.get(qid, {})]
        ra, rb = order([A[qid][i] for i in ids]), order([B[qid][i] for i in ids])
        for i in ids:
            base = A[qid][i]
            if mode == "rrf": p = 1 / (60 + ra[i]) + 1 / (60 + rb[i])
            elif mode == "mean": p = ((A[qid][i]["p"] or 0) + (B[qid][i]["p"] or 0)) / 2
            else: p = (1 + (B[qid][i]["p"] or 0)) if ra[i] <= n else (A[qid][i]["p"] or 0) / 10
            f.write(json.dumps({"qid": qid, "id": i, "rank": base["rank"], "rel": base["rel"], "p": p}) + "\n")
