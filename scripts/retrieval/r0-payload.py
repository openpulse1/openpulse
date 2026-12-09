"""R0 payload: joins the frozen questions with their cached embeddings and keywords.
Keywords are PULSE's fallback (the lower-cased question, as simplifyQuestion builds it) unless a
JSON file mapping question id to extracted keywords is given.
Usage: python3 r0-payload.py questions.json embeddings.json out.json [keywords.json]"""
import hashlib, json, re, sys
qs = json.load(open(sys.argv[1]))["questions"]
cache = json.load(open(sys.argv[2]))
given = json.load(open(sys.argv[4])) if len(sys.argv) > 4 else {}
simplify = lambda s: re.sub(r"\s+", " ", re.sub(r"[^a-z0-9\s]", " ", s.lower())).strip()
out = []
for q in qs:
    k = hashlib.sha256(f"text-embedding-3-small\n{q['question']}".encode()).hexdigest()
    d = {x: q[x] for x in ("id", "document", "answer", "answer_regex") if x in q}
    d["emb"] = "[" + ",".join(map(str, cache[k])) + "]"
    d["kw"] = given.get(q["id"], simplify(q["question"]))
    out.append(d)
json.dump(out, open(sys.argv[3], "w"))
print(f"questions={len(out)} keywords={'given' if given else 'fallback'}")
