"""R0 shadow index: copies knowledge_chunks (id, title, class, text, existing embedding) from
Postgres, read-only, into an Azure AI Search index for comparison. No embedding calls.
Auth: Entra token, or the admin key from SEARCH_API_KEY (env only). Prints counts only.
Usage: python3 r0-search-index.py create|load [resume_after_id]  (env PGHOST PGUSER PGDATABASE; az logged in)"""
import json, os, subprocess, sys, time, urllib.error, urllib.request
SERVICE = "https://srch-openpulse-prod.search.windows.net"
INDEX = "kc-shadow-r0"
API = "2024-07-01"

_tokens = {}

def token(resource):
    # Entra tokens last about an hour; reuse one for 30 minutes.
    hit = _tokens.get(resource)
    if hit and time.time() - hit[1] < 1800:
        return hit[0]
    value = subprocess.run(["az", "account", "get-access-token", "--resource", resource, "--query", "accessToken",
                           "-o", "tsv"], capture_output=True, text=True, check=True).stdout.strip()
    _tokens[resource] = (value, time.time())
    return value

def auth():
    # SEARCH_API_KEY (admin key, env only) when the signed-in identity has no data-plane role.
    key = os.environ.get("SEARCH_API_KEY")
    return {"api-key": key} if key else {"Authorization": f"Bearer {token('https://search.azure.com')}"}

def search(method, path, body=None):
    req = urllib.request.Request(f"{SERVICE}{path}?api-version={API}", method=method,
        data=None if body is None else json.dumps(body).encode(),
        headers={"Content-Type": "application/json", **auth()})
    for attempt in range(5):
        try:
            with urllib.request.urlopen(req, timeout=120) as r:
                return json.loads(r.read() or b"{}")
        except urllib.error.HTTPError as e:
            if e.code in (429, 503) and attempt < 4: time.sleep(2 ** attempt); continue
            raise SystemExit(f"search {method} {path}: http {e.code} {e.read()[:300]!r}")

SCHEMA = {
    "name": INDEX,
    "fields": [
        {"name": "id", "type": "Edm.String", "key": True, "filterable": True},
        {"name": "title", "type": "Edm.String", "searchable": True, "analyzer": "en.microsoft"},
        {"name": "document_type", "type": "Edm.String", "filterable": True, "facetable": True},
        {"name": "content", "type": "Edm.String", "searchable": True, "analyzer": "en.microsoft"},
        {"name": "embedding", "type": "Collection(Edm.Single)", "searchable": True, "dimensions": 1536,
         "vectorSearchProfile": "hnsw-cosine", "retrievable": False, "stored": False},
    ],
    "vectorSearch": {"algorithms": [{"name": "hnsw", "kind": "hnsw", "hnswParameters": {"metric": "cosine"}}],
                     "profiles": [{"name": "hnsw-cosine", "algorithm": "hnsw"}]},
    "semantic": {"configurations": [{"name": "default", "prioritizedFields": {
        "titleField": {"fieldName": "title"}, "prioritizedContentFields": [{"fieldName": "content"}]}}]},
}

def pg_page(after, n):
    # Page on the uuid primary key (same order as its text form) and build JSON only for the page:
    # ordering by id::text made Postgres serialise every row before picking 1,000.
    start = after or "00000000-0000-0000-0000-000000000000"
    sql = (f"begin read only; with page as (select id from knowledge_chunks where embedding is not null "
           f"and classification_status <> 'rejected' and id > '{start}'::uuid order by id limit {n}) "
           f"select json_build_object('id', k.id::text, 'title', k.source_title, 'document_type', k.document_type, "
           f"'content', k.content, 'embedding', k.embedding::text) from knowledge_chunks k join page using (id) "
           f"order by k.id; rollback;")
    env = dict(os.environ, PGPASSWORD=token("https://ossrdbms-aad.database.windows.net"))
    out = subprocess.run(["psql", "-XAt", "-c", sql], capture_output=True, text=True, env=env, check=True).stdout
    return [json.loads(l) for l in out.splitlines() if l.startswith("{")]

if sys.argv[1] == "create":
    search("PUT", f"/indexes/{INDEX}", SCHEMA)
    print(f"index {INDEX} created or updated")
elif sys.argv[1] == "load":
    after, total = (sys.argv[2] if len(sys.argv) > 2 else ""), 0  # resume after a logged id
    while True:
        rows = pg_page(after, 1000)
        if not rows: break
        for i in range(0, len(rows), 100):
            batch = [{"@search.action": "mergeOrUpload", **r, "embedding": json.loads(r["embedding"])} for r in rows[i:i+100]]
            res = search("POST", f"/indexes/{INDEX}/docs/index", {"value": batch})
            bad = [v for v in res.get("value", []) if not v.get("status")]
            if bad: raise SystemExit(f"{len(bad)} documents refused, first: {bad[0].get('errorMessage')}")
        total += len(rows); after = rows[-1]["id"]
        print(f"loaded {total} after={after}", flush=True)
    print(f"done: {total} documents")
