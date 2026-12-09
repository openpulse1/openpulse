"""R0: rerank search candidates with Microsoft-Decision-1.1 (Foundry). For each question and
candidate chunk it asks one yes/no question and orders the candidates by the probability.
Scores are cached per (prompt version, question, chunk id), so reruns pay only for new pairs.
Stops before the token cap. Prints counts and usage only; the key comes from DECISION_API_KEY.
Usage: python3 -I r0-decision-rerank.py questions.json candidates.jsonl cache.jsonl out.jsonl [limit_q]"""
import concurrent.futures, hashlib, json, os, sys, threading, time, urllib.request, urllib.error

ENDPOINT = "https://openpulse1-api-resource.services.ai.azure.com/providers/microsoft/v1/systemone"
DEPLOYMENT = "Decision-1.1"
PROMPT_VERSION = "r0-relevance-v1"
TOKEN_CAP = 6_000_000
QUESTION = {
    "type": "noul",
    "instructions": "Does this passage contain the information needed to answer the question?",
    "criteria": {"true": "The passage states the facts the question asks for",
                 "false": "The passage is about something else or lacks the facts asked for"},
}
qpath, cpath, cache_path, out_path = sys.argv[1:5]
limit_q = int(sys.argv[5]) if len(sys.argv) > 5 else None
key = os.environ["DECISION_API_KEY"]
questions = {q["id"]: q["question"] for q in json.load(open(qpath))["questions"]}
cands = [json.loads(l) for l in open(cpath)]
if limit_q:
    keep = sorted({c["qid"] for c in cands})[:limit_q]
    cands = [c for c in cands if c["qid"] in keep]
ck = lambda c: hashlib.sha256(f"{PROMPT_VERSION}\n{questions[c['qid']]}\n{c['id']}".encode()).hexdigest()
cache = {}
if os.path.exists(cache_path):
    for l in open(cache_path):
        r = json.loads(l); cache[r["key"]] = r
lock = threading.Lock()
used = {"input": 0, "calls": 0, "errors": 0}
stop = threading.Event()

def call(c):
    if stop.is_set(): return
    body = json.dumps({"model": DEPLOYMENT,
        "state": {"question": questions[c["qid"]], "passage_title": c["title"], "passage": c["content"]},
        "questions": {"relevant": QUESTION}}).encode()
    for attempt in range(5):
        req = urllib.request.Request(ENDPOINT, data=body, headers={"Content-Type": "application/json", "api-key": key})
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                d = json.load(resp)
            p = d["answers"]["relevant"]["noul"]
            tokens = d.get("usage", {}).get("input_tokens", 0)
            with lock:
                used["input"] += tokens; used["calls"] += 1
                rec = {"key": ck(c), "qid": c["qid"], "id": c["id"], "p": p, "input_tokens": tokens}
                cache[rec["key"]] = rec
                with open(cache_path, "a") as f: f.write(json.dumps(rec) + "\n")
                if used["input"] >= TOKEN_CAP: stop.set()
            return
        except urllib.error.HTTPError as e:
            if e.code in (429, 500, 502, 503) and attempt < 4: time.sleep(2 ** attempt); continue
            with lock: used["errors"] += 1
            if attempt == 0 and e.code in (400, 401, 403, 404, 422): print(f"http {e.code} on {c['qid']}", file=sys.stderr)
            return
        except Exception:
            if attempt < 4: time.sleep(2 ** attempt); continue
            with lock: used["errors"] += 1
            return

todo = [c for c in cands if ck(c) not in cache]
with concurrent.futures.ThreadPoolExecutor(max_workers=8) as ex:
    list(ex.map(call, todo))
with open(out_path, "w") as f:
    for c in cands:
        r = cache.get(ck(c))
        f.write(json.dumps({"qid": c["qid"], "id": c["id"], "rank": c["rank"], "rel": c["rel"], "p": r["p"] if r else None}) + "\n")
print(f"pairs={len(cands)} scored_now={used['calls']} cached={len(cands)-len(todo)} errors={used['errors']} "
      f"input_tokens_now={used['input']} est_usd_now={used['input']/1e6*0.042:.4f} stopped_at_cap={stop.is_set()}")
