"""R0: rerank search candidates with a Foundry decision model (Microsoft-Decision-1 / 1.1).
Variants, from the published guidance (named state fields referenced by path, polarity so that
high means yes, descriptive score levels, several questions sharing one state):
  noul-v1    one request per pair; one yes/no question; flat state (first run)
  noul-v2    one request per pair; named state fields referenced by path
  score-v1   one request per pair; four descriptive relevance levels; sorts by the weighted score
  batch-v1   one request per question; its top-20 passages in the state, one yes/no per passage
Scores are cached per (variant, deployment, question, chunk); stops at the token cap.
Prints counts and usage only; the key comes from DECISION_API_KEY.
Usage: python3 -I r0-decision-rerank.py VARIANT DEPLOYMENT questions.json candidates.jsonl cache.jsonl out.jsonl"""
import concurrent.futures, hashlib, json, os, sys, threading, time, urllib.error, urllib.request

ENDPOINT = "https://openpulse1-api-resource.services.ai.azure.com/providers/microsoft/v1/systemone"
TOKEN_CAP = 8_000_000
BATCH_POOL = 20
variant, deployment, qpath, cpath, cache_path, out_path = sys.argv[1:7]
assert variant in ("noul-v1", "noul-v2", "score-v1", "batch-v1") and deployment in ("Decision-1", "Decision-1.1")
key = os.environ["DECISION_API_KEY"]
questions = {q["id"]: q["question"] for q in json.load(open(qpath))["questions"]}
cands = [json.loads(l) for l in open(cpath)]
if variant == "batch-v1":
    cands = [c for c in cands if c["rank"] <= BATCH_POOL]
ck = lambda c: hashlib.sha256(f"{variant}\n{deployment}\n{questions[c['qid']]}\n{c['id']}".encode()).hexdigest()
cache = {}
if os.path.exists(cache_path):
    for l in open(cache_path):
        r = json.loads(l); cache[r["key"]] = r
lock, stop = threading.Lock(), threading.Event()
used = {"input": 0, "calls": 0, "errors": 0}

def pair_body(c):
    q, title, text = questions[c["qid"]], c["title"], c["content"]
    if variant == "noul-v1":
        return {"state": {"question": q, "passage_title": title, "passage": text}, "questions": {"relevant": {
            "type": "noul", "instructions": "Does this passage contain the information needed to answer the question?",
            "criteria": {"true": "The passage states the facts the question asks for",
                         "false": "The passage is about something else or lacks the facts asked for"}}}}
    state = {"question": q, "passage": {"source": title, "text": text}}
    if variant == "noul-v2":
        return {"state": state, "questions": {"relevant": {"type": "noul",
            "instructions": "Does `passage.text` state the facts needed to answer `question`?",
            "criteria": {"true": "`passage.text` itself contains the specific fact, name, number or provision that `question` asks for",
                         "false": "`passage.text` is about another subject, or only mentions the topic without the asked-for fact"}}}}
    return {"state": state, "questions": {"relevant": {"type": "score",
        "instructions": "How well does `passage.text` answer `question`?",
        "criteria": ["`passage.text` is about a different subject from `question`",
                     "`passage.text` is on the same subject as `question` but does not contain what it asks for",
                     "`passage.text` contains part of what `question` asks for",
                     "`passage.text` contains exactly what `question` asks for"]}}}

def post(body):
    data = json.dumps({"model": deployment, **body}).encode()
    for attempt in range(5):
        req = urllib.request.Request(ENDPOINT, data=data, headers={"Content-Type": "application/json", "api-key": key})
        try:
            with urllib.request.urlopen(req, timeout=60) as resp:
                return json.load(resp)
        except urllib.error.HTTPError as e:
            if e.code in (429, 500, 502, 503, 529) and attempt < 4: time.sleep(2 ** attempt); continue
            print(f"http {e.code}: {e.read()[:200]!r}", file=sys.stderr); return None
        except Exception:
            if attempt < 4: time.sleep(2 ** attempt); continue
            return None

def record(c, p, tokens):
    with lock:
        used["input"] += tokens; used["calls"] += 1
        rec = {"key": ck(c), "qid": c["qid"], "id": c["id"], "p": p, "input_tokens": tokens}
        cache[rec["key"]] = rec
        with open(cache_path, "a") as f: f.write(json.dumps(rec) + "\n")
        if used["input"] >= TOKEN_CAP: stop.set()

def run_pair(c):
    if stop.is_set(): return
    d = post(pair_body(c))
    if not d:
        with lock: used["errors"] += 1
        return
    a = d["answers"]["relevant"]
    record(c, a["noul"] if variant != "score-v1" else a["score"] / 3, d.get("usage", {}).get("input_tokens", 0))

def run_batch(group):
    if stop.is_set(): return
    q = questions[group[0]["qid"]]
    state = {"question": q, "passages": {f"p{c['rank']:02d}": {"source": c["title"], "text": c["content"]} for c in group}}
    qs = {f"p{c['rank']:02d}": {"type": "noul",
          "instructions": f"Does `passages.p{c['rank']:02d}.text` state the facts needed to answer `question`?",
          "criteria": {"true": "That passage itself contains the specific fact, name, number or provision asked for",
                       "false": "That passage is about another subject, or only mentions the topic"}} for c in group}
    d = post({"state": state, "questions": qs})
    if not d:
        with lock: used["errors"] += 1
        return
    tokens = d.get("usage", {}).get("input_tokens", 0)
    for i, c in enumerate(group):
        record(c, d["answers"][f"p{c['rank']:02d}"]["noul"], tokens if i == 0 else 0)

todo = [c for c in cands if ck(c) not in cache]
with concurrent.futures.ThreadPoolExecutor(max_workers=8) as ex:
    if variant == "batch-v1":
        groups = {}
        for c in todo: groups.setdefault(c["qid"], []).append(c)
        list(ex.map(run_batch, groups.values()))
    else:
        list(ex.map(run_pair, todo))
with open(out_path, "w") as f:
    for c in cands:
        r = cache.get(ck(c))
        f.write(json.dumps({"qid": c["qid"], "id": c["id"], "rank": c["rank"], "rel": c["rel"], "p": r["p"] if r else None}) + "\n")
print(f"variant={variant} deployment={deployment} pairs={len(cands)} scored_now={used['calls']} "
      f"cached={len(cands)-len(todo)} errors={used['errors']} input_tokens_now={used['input']} "
      f"est_usd_now={used['input']/1e6*0.042:.4f} stopped_at_cap={stop.is_set()}")
