# Sealed retrieval harness

Run from the repository root with Node 22.16.0 and the installed dependencies. The runner uses /usr/bin/python3 and /usr/bin/psql. Plan and compare are offline.

```sh
h() { node_modules/.bin/tsx scripts/retrieval/harness.ts "$@"; }
setfile=docs/retrieval/r0/questions-v1.json
h plan "$setfile"
# Only with separate approval for paid embeddings
h embed "$setfile" --yes-paid
# Supply an authorized read-only connection via standard PG settings
h run "$setfile"
# Optional second mode with SEARCH_API_KEY in the environment
h run "$setfile" --search-index kc-shadow-r0
# Production keyword path: PULSE's own extracted keywords, frozen per set
h run "$setfile" --keywords <set>.keywords.json
h compare current/summary.json baseline/summary.json
```

For a new JSON set, use `frozen` (ISO date or true) and a nonempty `questions` array. Each row needs a unique `id`, `class`, `question`, a document prefix in `document` and exactly one of `answer` or `answer_regex`. For `no_answer` omit the document and both answers. Use letters, digits, underscores and hyphens for labels. Run plan and record its `sha256` at the root before embedding. It hashes compact UTF-8 JSON with recursively sorted keys, preserving array order and excluding the root seal. Plan also reports the raw file hash. The original v1 file uses a pinned byte hash. Preserve frozen files and create a new version for changes.

Embed checkpoints each unique text in `<set>.embeddings.json` beside the set. A matching cache resumes without paying again for completed texts. Investigate an interrupted paid request before clearing a stale lock. Run refuses mismatched, damaged or incomplete caches. It calls the Postgres hybrid function with R0 fallback keywords, or with `--keywords` a frozen file `{"sha256": <set seal>, "keywords": {<id>: <keywords>}}` holding PULSE's extracted keywords for every question. It optionally adds AI Search hybrid using the cached vectors. It performs no keyword extraction, semantic reranking or embedding. The summary records `fallback` or the keyword file's hash, and compare refuses runs whose keywords differ.

On 16 December the v1 set reproduced both 9 December baselines on production: fallback keywords Hit@5 0.49, MRR 0.37; the 9 December DeepSeek keywords Hit@5 0.75, Hit@10 0.82, MRR 0.62. The keyword path is the baseline to beat.

Each run creates a private `$HOME/openpulse-evidence/harness-<set>-<UTC>/` directory. Verify `sha256sum -c SHA256SUMS` inside it. `run.tsv` and the original R0 table cover answerable questions. `report.md` and `summary.json` separately record the top fused score and up to five titles for each negative. No score floor is assumed.

Compare requires matching seals, vectors, rule, modes and class sizes. It checks unrounded Hit@5 and MRR@10 for each mode. A loss greater than one question overall or at least two within a class exits 1. Success exits 0 and invalid inputs or execution errors exit 2. This measures retrieval only. Answer acceptance remains a separate check.

Run the disposable integration test with `HARNESS_DB_TEST=isolated-local node_modules/.bin/vitest run __tests__/retrieval-harness.test.ts`. It requires the local `pgvector/pgvector:pg17` image and disables networking.
