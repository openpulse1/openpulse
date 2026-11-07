# Benchmark data

The code, tests, notes and the one label file without source text are in Git. The frozen candidate pools (`frozen/`), run output
(`out/`) and the experiment and prospective result files that carry article text are not, in line
with the fixture rule: the repository holds URLs, hashes and spans, never raw source text.

On 7 November 2026 those 39 files were copied to
`~/openpulse-evidence-private/rerank-benchmark-20261107/tree/`, keeping their paths, with
`SHA256SUMS` and the list in `excluded.txt`. To rerun a benchmark, restore them into this folder
and check them with `sha256sum -c` against that manifest. `.gitignore` keeps them out of commits.

## Label files with article openings

Sixteen label files under `labels/` carry an `opening` for each candidate: the first 280
characters of the article, produced by `src/pools.ts`. That is raw source text, so on 7 November
2026 they were removed from Git and archived with checksums in
`~/openpulse-evidence-private/rerank-benchmark-20261107/labels-with-openings/` (`paths.txt` lists
them). They are listed in `.gitignore`. Restore them into `labels/` before running the benchmark.
The one label file without openings stays in Git.
