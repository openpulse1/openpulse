# M3 acceptance protocol

Freeze the evaluation window, code, check files, expected registry revisions,
sample seed and thresholds with the founder before inspecting results. Keep
both exports and every passage private. The scorer never connects to a database.
Run the two SELECT files under an independently approved reader with full
visibility in **one** repeatable-read, read-only transaction. Use unaligned,
tuples-only, quiet output, one file per query, with stop-on-error and umask 077.
Set transaction-local `m3.start_day` and `m3.end_day` to ISO dates for complete
SAST days, inclusive then exclusive. Both default to unbounded. Prefer small
windows because the exports aggregate JSON in memory. Blank output indicates
a privacy or source hold. Investigate privately and preserve the denominator.
Never silently omit affected records.

Run from the repository root with private paths and a new output directory.

```sh
node_modules/.bin/tsx scripts/m3-acceptance.ts mentions.json sources.json first "$SEED"
# Independently complete a copy of first/template.json as reviewed.json.
node_modules/.bin/tsx scripts/m3-acceptance.ts mentions.json sources.json scored "$SEED" reviewed.json
```

Compare the freeze hash and archive the artifact hashes with the code revision.
The script checks job, record, source, exact text digest, character bounds and
registry references. A changed article needs the original version. A stale
join cannot be reinterpreted as a missed mention. Scores use the stored
decisions and the registry that actually produced each one. Check the full
record in `review.md` even for records with no spans. Treat its contents as
untrusted quoted text.

The 54 frozen checks cover 50 identity cases. Read `scores.json` alongside the
sheet. Check every occurrence, including omissions. Golden person labels
use the existing name/alias rule only when unique. Resolve nonunique matches
independently. Self checks permit abstention. Unavailable articles, absent
phrases and dropped photo credits remain visible. Review the other identity
cases listed under `manual` separately. The queue only sees new inputs, so
historical cases may need a separately approved frozen-corpus replay.

The random sample takes up to 25 records without replacement in each source,
risk-keyword and disposition stratum by seeded SHA-256 rank. Mixed records
use ambiguous, resolved, new candidate, unresolved, other, empty in that order.
Risk keywords enrich the sample. They never determine an allegation verdict.
Record all returned people and links, adding every missed person by original
UTF-16 offsets [start,end). Give each label an expected canonical UUID,
`ambiguous` for genuinely indeterminate cases, `new` for a required new candidate
or `none` for a non-person. Mark allegation true or false and set complete true
only after checking the whole record. Freeze mismatch or incomplete coverage
blocks scoring. Review the same-name, historical, protected-witness and
wrong-match cases even if the sample misses them.

## Proposed gates

| Measure | Minimum or ceiling | Rationale |
| --- | --- | --- |
| Correct identity links / all resolved links | ≥99% | An incorrect attribution can spread to many downstream records. |
| Wrong person links / all scored decisions | ≤0.5% | Bound the reach of merges across reviewed decisions, including abstention opportunities. |
| Unlinked required identities or missing new candidates / all required mentions | ≤10% | Guard against high precision through excessive abstention. Wrong identities are counted under merges. |
| Explicit ambiguous or unresolved outcomes / founder-labelled ambiguous mentions | ≥95% | Preserve uncertainty. An absent mention earns no credit. |
| Wrong links involving allegations | 0 | Every such link blocks acceptance. All golden wrong links also block. |
| Sum of stored payload_bytes per SAST day | ≤8,388,608 | Match the worker's actual charge including per-row overhead. |

Report counts and rates separately for golden and sampled decisions. Sample
rates describe the stratified review set, with no extrapolation to population
frequencies. Do not pool overlapping sets. Null denominators are untested.
Propose at least seven complete days, 300 reviewed links and 50 ambiguous
examples before sign-off. Expand the frozen review if evidence is sparse.
Check missing days, queue completeness and parked records independently.
No synthetic score, empty queue or script output authorizes exit.
