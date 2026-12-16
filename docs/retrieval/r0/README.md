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

## B3 hybrid adapter

With read approval, an authenticated Azure CLI session with Search data read access and the sealed embedding cache, run `h run "$setfile" --retrieval index`. This measures the application's hybrid leg against the `knowledge` alias using the full question and the cached vector. The runner excludes application priority and lexical assembly, just as the Postgres benchmark scores its RPC directly. It refuses provider errors instead of scoring a Postgres fallback. Do not combine it with `--search-index` or `--keywords`. The summary records the retrieval backend, and the common hybrid column allows comparison to the corresponding Postgres run without a keyword file.

The backend uses its system identity. With KNOWLEDGE_RETRIEVAL unset or unrecognised it uses Postgres. In shadow mode it serves Postgres and logs the two hybrid ID lists (up to ten per leg) and latencies before priority assembly. In index mode a failed, invalid or empty Search response falls back to the same Postgres RPC with the same vector and class restrictions. The Search deadline is 1,500 ms including backend token acquisition. The existing table-based title, keyword, Chapter 9 and manifesto searches still run when applicable. Set KNOWLEDGE_RETRIEVAL=postgres to roll back.

## B4 Decision measurements

Use the sealed question file beside its matching embedding cache. With separate approval for each Search read and paid run, use the commands below once per set. The first two commands print estimates and refuse before retrieval when the paid switch is absent.

```sh
h run "$setfile" --retrieval index --rerank batch20 --floor 0
h run "$setfile" --retrieval index --rerank pair50 --floor 0
h run "$setfile" --retrieval index --rerank batch20 --floor 0 --allow-paid
h run "$setfile" --retrieval index --rerank pair50 --floor 0 --allow-paid
```

The harness uses the signed-in CLI identity for Search and Decision. The backend uses its managed identity. Both use the Cognitive Services audience for Decision. Only if key authentication is required, supply KNOWLEDGE_DECISION_API_KEY through a secret reference. A configured key overrides Entra for Decision only. Never put a credential on the command line.

The estimate uses the December observations rounded to 800 tokens per batch passage or 850 per pair at USD 0.042 per million input tokens. The per-run budget is 8 million input tokens. Each dispatch reserves the UTF-8 request size plus 512 tokens for overhead. Confirmed usage replaces the reservation and uncertain attempts consume the full reservation. This is a client-side limit. Verify actual billed usage separately. A failed question stops the benchmark. Inspect the log before authorizing another run.

The harness scores up to ten retained chunks. The summary records per-question scores, IDs, usage and counts including no-answer questions. The original hybrid score stays attached to each retained chunk. Use the rerank probabilities in the summary for floor analysis. A changed floor on a new live run incurs new charges.

KNOWLEDGE_RERANK defaults to off. Shadow uses only the original pool to preserve the served order and latency. On widens the candidate pool to 20 by default or 50 with KNOWLEDGE_RERANK_MODE=pair50. Both modes leave priority assembly and document restrictions in place. No production floor or document cap is selected yet. Before activation, confirm both sets reach Hit@5 of 0.93 and MRR of 0.80 or higher with no class regression. Choose any floor separately using answer reviews and no-answer cases.
