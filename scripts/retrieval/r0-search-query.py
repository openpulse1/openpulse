"""R0 on the AI Search shadow index: runs each frozen question as hybrid search (BM25 on the
question text plus the cached question embedding) with or without the semantic ranker, keeps the
top 50 and marks relevance with the frozen rule. Entra token, or SEARCH_API_KEY (env only). Prints counts only.
Usage: python3 -I r0-search-query.py questions.json embeddings.json hybrid|semantic out.jsonl"""
import hashlib, json, os, subprocess, sys, time, urllib.error, urllib.request
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from r0_relevance import relevant
SERVICE, INDEX, API = "https://srch-openpulse-prod.search.windows.net", "kc-shadow-r0", "2024-07-01"
qpath, epath, mode, out = sys.argv[1:5]
qs = json.load(open(qpath))["questions"]
emb = json.load(open(epath))
key = os.environ.get("SEARCH_API_KEY")
tok = None if key else subprocess.run(["az", "account", "get-access-token", "--resource", "https://search.azure.com", "--query",
                      "accessToken", "-o", "tsv"], capture_output=True, text=True, check=True).stdout.strip()
rows, ranked = [], 0
for q in qs:
    vec = emb[hashlib.sha256(f"text-embedding-3-small\n{q['question']}".encode()).hexdigest()]
    body = {"search": q["question"], "top": 50, "select": "id,title,content",
            "vectorQueries": [{"kind": "vector", "vector": vec, "k": 50, "fields": "embedding"}]}
    if mode == "semantic":
        body |= {"queryType": "semantic", "semanticConfiguration": "default"}
    req = urllib.request.Request(f"{SERVICE}/indexes/{INDEX}/docs/search?api-version={API}", data=json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json", **({"api-key": key} if key else {"Authorization": f"Bearer {tok}"})})
    for attempt in range(5):
        try:
            with urllib.request.urlopen(req, timeout=60) as r: res = json.load(r); break
        except urllib.error.HTTPError as e:
            if e.code in (429, 503) and attempt < 4: time.sleep(2 ** attempt); continue
            raise SystemExit(f"{q['id']}: http {e.code} {e.read()[:300]!r}")
    docs = res.get("value", [])
    if mode == "semantic" and docs and "@search.rerankerScore" in docs[0]: ranked += 1
    for i, d in enumerate(docs, 1):
        rows.append({"qid": q["id"], "rank": i, "id": d["id"], "title": d["title"], "content": d["content"],
                     "rel": relevant(q, d["title"], d["content"])})
with open(out, "w") as f:
    for r in rows: f.write(json.dumps(r) + "\n")
print(f"mode={mode} questions={len(qs)} rows={len(rows)} semantic_ranked={ranked}")
