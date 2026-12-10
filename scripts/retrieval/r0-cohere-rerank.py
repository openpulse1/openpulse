"""R0: rerank search candidates with Cohere Rerank 3.5 on AWS Bedrock (eu-central-1). One call
per question over its top `pool` candidates (title + text); relevance_score becomes `p`. Results
are cached per (model, question, candidate ids). Credentials: the rerank-only IAM user, from
BEDROCK_KEY_ID / BEDROCK_SECRET (env only). Prints counts only.
Usage: python3 -I r0-cohere-rerank.py questions.json candidates.jsonl pool cache.jsonl out.jsonl"""
import concurrent.futures, hashlib, json, os, sys, threading, time
import boto3
MODEL, REGION, MAX_CHARS = "cohere.rerank-v3-5:0", "eu-central-1", 12000
qpath, cpath, pool, cache_path, out_path = sys.argv[1], sys.argv[2], int(sys.argv[3]), sys.argv[4], sys.argv[5]
questions = {q["id"]: q["question"] for q in json.load(open(qpath))["questions"]}
groups = {}
for l in open(cpath):
    c = json.loads(l)
    if c["rank"] <= pool: groups.setdefault(c["qid"], []).append(c)
client = boto3.client("bedrock-runtime", region_name=REGION, config=__import__("botocore.config").config.Config(retries={"max_attempts": 1}), aws_access_key_id=os.environ["BEDROCK_KEY_ID"],
                      aws_secret_access_key=os.environ["BEDROCK_SECRET"])
def key(qid, g):
    ids = ",".join(c["id"] for c in g)
    return hashlib.sha256(f"{MODEL}|{questions[qid]}|{ids}".encode()).hexdigest()
cache = {}
if os.path.exists(cache_path):
    for l in open(cache_path): r = json.loads(l); cache[r["key"]] = r
lock, stats = threading.Lock(), {"calls": 0, "errors": 0}

def run(qid):
    g = sorted(groups[qid], key=lambda c: c["rank"])
    k = key(qid, g)
    if k in cache: return
    docs = [f"{c['title']}\n{c['content']}"[:MAX_CHARS] for c in g]
    for attempt in range(8):
        try:
            resp = client.invoke_model(modelId=MODEL, body=json.dumps({"query": questions[qid], "documents": docs,
                                       "top_n": len(docs), "api_version": 2}))
            break
        except client.exceptions.ThrottlingException:
            time.sleep(min(60, 5 * 2 ** attempt))
    try:
        resp = resp if "resp" in locals() else client.invoke_model(modelId=MODEL, body=json.dumps({"query": questions[qid], "documents": docs,
                                   "top_n": len(docs), "api_version": 2}))
        res = json.loads(resp["body"].read())["results"]
    except Exception as e:
        with lock: stats["errors"] += 1
        print(f"{qid}: {type(e).__name__}: {str(e)[:160]}", file=sys.stderr); return
    scores = {g[r["index"]]["id"]: r["relevance_score"] for r in res}
    with lock:
        stats["calls"] += 1
        cache[k] = {"key": k, "qid": qid, "scores": scores}
        with open(cache_path, "a") as f: f.write(json.dumps(cache[k]) + "\n")

with concurrent.futures.ThreadPoolExecutor(max_workers=1) as ex: list(ex.map(run, groups))
with open(out_path, "w") as f:
    for qid, g in groups.items():
        s = cache.get(key(qid, sorted(g, key=lambda c: c["rank"])), {}).get("scores", {})
        for c in g: f.write(json.dumps({"qid": qid, "id": c["id"], "rank": c["rank"], "rel": c["rel"], "p": s.get(c["id"])}) + "\n")
print(f"model={MODEL} pool={pool} questions={len(groups)} called_now={stats['calls']} errors={stats['errors']} "
      f"est_usd_now={stats['calls']*0.002:.3f}")
