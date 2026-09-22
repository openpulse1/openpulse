# PULSE retrieval close-out on the N2 baseline — package P — 2026-09-22

Integrated locally and offline verified. **NOT committed, pushed, released or
live evaluated.** HEAD remains `ef09771d5d58db142751051acfb0096957ab20aa`.

This closes the reliability round. It does not open another.

## What was integrated

Production baseline: **HEAD + the verified A–N2 sequence (22 patches)**.
`lib/ai/agent-context.ts` is now
`ce633147928912f4bdb2a52e94af2c6b3a90a5478d5de5f3d91182fec125a348`.

**The N3 and O production changes are both removed, and no new retrieval rule
replaces them.** Three attempts decided between the two relaxations by the
*shape* of the query (fixed position, shared first word, term-count floor) and
one by the *size* of the result (package O). Each was disproved by measurement.
Rather than write a fourth under time pressure, the round closes on the earlier
baseline with the remaining failures documented.

Integration diff: `P-n2-closeout-candidate.patch`, SHA-256
`3464b073caf1230ca6df955d415f969de02c5830278d18f6ef60ae91297874cc`, applied
exactly to its six paths. The seventh permitted path,
`__tests__/agent-nonleading-report-framing.test.ts`, needed no change. All seven
files are byte-identical to the independently reviewed candidate.

## Retained improvements

- The shared test fixture `__tests__/agent-eval/named-retrieval.ts`, plus the
  consolidation of the three named retrieval files.
- The **exact-I15 permanent detector** for evidence ordering across subjects.
- The **P2/P3 regression cases**, which this baseline passes.
- **Permanent corpus-size coverage**: the same requests measured at 1/14, 1/1
  and 2/1, backed by a shared `sizedCorpus` fixture.

That last item is the structural lesson of the round. Package O's rule kept
whichever relaxation matched fewer rows, and every fixture it was validated
against had one target against fourteen competitors — a shape in which the
correct answer is always the smaller set. The rule could not fail against its
own evidence. Relative result size is a property of the corpus, not of the
request, and these checks exist so that no future selection rule is validated
against a single corpus composition again.

## Known wrong-subject delivery, retained

These are **not repaired**. Each is carried as a documented-failure check that
asserts the break as it currently behaves, including how many unrelated passages
reach the answer.

| case | delivered | note |
| --- | --- | --- |
| R2a repeated subject word | 0 target, **5 competing** | also fails at 1/1 and 2/1 (1 competing each) |
| R2b extractor reordering | 0 target, **5 competing** | |
| R3 shorter stored name | 0 target, **5 competing** | **loses O's abstention** |
| WB World Bank funding | 0 target, **5 competing** | see attribution below |

**R3 is a real regression against package O and is recorded as one.** Under O
that request delivered nothing; on this baseline it substitutes five
other-subject passages. Abstention is strictly safer than substitution, and this
trade is accepted deliberately, not neutral.

**WB attribution, stated precisely:** post-M **abstained** on this request;
package N introduced the wrong-subject delivery; N2, N3 and O all retain it. It
is not correct to say every state fails it — post-M did not.

A documented-failure check passing means the defect has not moved. **It does not
mean the feature works.** These checks are separated from successful-delivery
checks in their own describe blocks for exactly that reason.

## Validation

```text
five focused test files:                177 passed (50 + 41 + 34 + 25 + 27), exit 0
  of which documented-failure checks:     8
  of which successful-delivery checks:  169
full suite, working tree:               80 files, 2,123 passed, exit 0
full suite, packaged reconstruction:    79 files, 2,114 passed, exit 0
npm run typecheck:                      exit 0
eslint, scoped to the 7 paths:          0 errors, 8 warnings
npm run build:                          exit 0, route table 38 lines
exact I15:                              fails under its isolated mutation, passes reverted
```

Check arithmetic: package O's packaged baseline was 2,095; this candidate adds
**18 corpus-size checks plus 1 session/retrieval check** = 2,114. The working
tree carries the unrelated nine-check `rss-repair-probe.test.ts` on top: 2,123.

Lint is **8 warnings, down from package O's 9** — the extra cognitive-complexity
warning left with O's acceptance rule. The remaining eight are the same eight,
at the same rules, as the A–N2 baseline.

Diff size, corrected: the production source is **16 lines added, 81 removed, net
−65**. Across all six changed files the diff is **215 insertions, 151 deletions,
net +64**, because coverage was added to existing test files.

## Changed assertions of note

Full itemisation is in the reviewed candidate report, kept outside the
repository. The ones that change meaning:

- R2a, R2b move from delivery expectations to documented failures; R3 moves from
  an abstention expectation to a documented failure.
- Eight ladder characterizations were re-measured against this baseline (tier
  counts 4→3 and 3→2), several strengthened to assert that a damaging tier is
  never asked at all.
- **Tenancy isolation was split from retrieval success.** The tenancy check
  previously bundled a delivery assertion, so an unrelated retrieval difference
  made a tenant-isolation check fail and read like a security regression. It now
  asserts session scoping and non-leakage only; a separate check carries the
  retrieval contract. Non-leakage assertions are unchanged and still pass.
- One check titled "…while abstaining" was renamed "…while substituting": the
  request it measures no longer abstains. Its assertions were already correct
  and still pass — only the name had drifted.

## Deferred to the dedicated PULSE week

1. The design problem itself: identifying a requested subject without relying on
   corpus-dependent signals. Query-shape rules and row-count selection are both
   now disproved by measurement.
2. R2a, R2b, R3 and WB.
3. Adjacent addressed openings; one-term subjects; three-way requests; thin
   comparison sides.
4. The D1–D12 delivery proposal — recorded, unimplemented, separately
   authorized.
5. Network-trap coverage (the H3 mutation survivor) and the load-sensitive
   body-limit test.

## Evidence boundary

Everything above is **offline request-contract evidence on synthetic corpora**,
measured through the real chat route with auth, the usage lease, knowledge and
PMG search, keyword extraction, writes and the answer provider stubbed.
Retrieval, evidence assembly and the route are real.

It establishes what is searched for, selected and delivered. It does **not**
establish live answer quality, live extractor behaviour, or anything a browser
renders. **No browser was executed.** Aggregate counts over synthetic cases do
not measure real-world frequency.

**PULSE is not live-validated by any of this.** No paid call, production access,
deployment, benchmark re-freeze, staging, commit or push occurred. The
integration is local and uncommitted.
