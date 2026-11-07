# New-data check of the dateline correction — findings

**2026-09-13.** One select-only production read, frozen before evaluation.
- **Records:** `SELECTION.md` (procedure, hashed before the read), `manifest.json` (hashes and times), `judged-set.json`, `judgements.json`, `evaluation.json`.
- **Reproduced by:** `screen.spec.ts` (verifies the frozen judged set) and `evaluate.spec.ts`.
- **No grammar change** followed this sample.

## Procedure as executed

| Step | Record |
|---|---|
| Selection procedure hashed | 12:36:48 UTC (`a27afbba…`) |
| Capture | One attempt: `RERANK_PRODUCTION_READ=1 RERANK_PRODUCTION_READ_SCOPE=articles:select npm run -s capture:dateline:live`. HTTP GET only, prospective-capture query shape and 1,000-row limits. T = 12:37:15.992 UTC; read finished 12:37:25.177 UTC; boundary checks passed; no province saturated |
| Snapshot frozen | `snapshot-2026-09-13T123715992Z.json` (`0ed42dbb…`), made read-only, hashed at 12:37:43 UTC |
| Mechanical screen | 118 rows, 71 new (not in any earlier frozen corpus). 8 qualify (byline timestamp and/or dateline shape; no classifier run) → 8 articles, 10 pairs. The judged set is frozen and verified on every rerun |
| Judgements | Recorded under the audit rubric and hashed at 12:40:00 UTC, before either classifier ran on any snapshot row |
| Evaluation | After the hash. Pre-correction = benchmark replica. Corrected = the application's `classifyGeoFocus`, required to equal the reviewed variant (it does) |

After use, the capture package script was removed, because the benchmark's isolation guard allows only the prospective live runner a script. The runner stays gated and refuses a second snapshot.

## Result — informative, and small

| Pair | Before → after | Judged | Change |
|---|---|---|---|
| Yellow Level 4 rain warning for the Western Cape and Northern Cape (Gauteng pair) | shared → incidental | Event in WC and NC; Johannesburg only the dateline | **supported correction** |
| Robotics competition (Gauteng pair) | primary → incidental | Event at a Pretoria arena. The venue sentence starts past character 400, so the classifier input names Pretoria only in the dateline | **regression**: correct local → missed local |
| The other 8 pairs | unchanged | 7 correct eligible (a genuine in-window mention, a title mention, or a non-gazetteer dateline); 1 missed local (Kempton Park, not in the gazetteer; unaffected) | — |

**Formats:**
- 10 recognised datelines across all 118 snapshot rows, 6 of them gazetteer places;
- no ambiguous format;
- every dateline-bearing row came from one copy convention.

## What it shows

- **The correction works on unseen copy:** a Gauteng dateline no longer makes a Western Cape and Northern Cape warning local to Gauteng.
- **It also confirms, on unseen data, the risk recorded for the four uncertain audit removals.**
  - When the only in-window evidence is the dateline and the dateline city really is the event's place, local reporting is no longer recognised.
  - The article stays in the pool and can still be delivered, but not as local evidence.
  - The previous classification was right for the wrong reason. The window rule (400 characters, unchanged) is what hides the confirming sentence.

## Limits

- **Tiny sample:** 8 articles, 10 pairs, one instant, one publisher convention. One regression in 2 changes is an observation, not a rate.
- **Not blind:** one reviewer, who knew the grammar and could anticipate outcomes while judging, although the judgements were hashed first.
- **Scope:** the snapshot overlaps the previous capture's day, so only 71 rows were new.
- **Classification only:** no delivery measurement, because the snapshot is not a retrieved pool.
