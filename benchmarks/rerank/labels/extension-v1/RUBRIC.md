# Label extension v1 — rubric

Recorded 2026-09-13, before any judgement in this extension. Its SHA-256 is
entered in `manifest.json` before the first extension label file is written.

## Scope

- **Cases:** R2a, R2b, R2c, H1, N1, J2, K1, K2.
- **No Cohere output exists for these cases.** Checked 2026-09-13: the ledger and
  calibration artifact contain only R1.
- **Not in scope:** R1 has Cohere output and is not relabelled. G1, S1–S5 and J1
  are already complete.
- **Original label files are not modified.** This extension sits beside them.
- **Designated labels in `cases.ts` are pre-registered and are not overridden.**
  Where the reviewer disagrees, the disagreement goes in `ambiguity` and the
  designated content class stands.

## Evidence

- **Judge from the stored text** of the frozen row: title plus stored body
  (summary or content), as frozen.
- **Not ground truth:** geographic tags, retrieval position, tiers and
  deterministic scores.
- **The headline** identifies the story. A fact that appears only in the
  headline is not stored evidence.
- **Reading depth:** the reviewer reads at least the first 1,200 cleaned
  characters, plus keyword-in-context extracts from the rest of the body. A
  judgement that depends on text beyond what was read is marked in `ambiguity`.

## Fields per candidate

### 1. `label` — content class

The existing taxonomy, plus `uncertain`. It is classified against a
**reference province** and does not depend on the question.

| Case | Reference province |
|---|---|
| R2a, R2b, R2c, H1 | Western Cape (named in the question) |
| J2 | Gauteng (named in Q1) |
| K1, K2 | Gauteng (inherited from Q1; Q2 is its follow-up) |
| N1 | none named; Gauteng is used as the corpus scope, and N1's geographic classes are informational only |

| Label | Meaning |
|---|---|
| `municipal_in_province` | Subject is local government in the reference province: a municipality, council, mayor or MMC, ward, municipal service delivery, or municipal elections/campaigning |
| `municipal_other_province` | Local-government subject located in another province |
| `wrong_province_content` | Not local government; the reported events or sites are outside the reference province |
| `geography_only` | Located in the reference province; subject is not local government |
| `headline_only` | Stored body has no reportable substance (empty, a teaser or quote fragment without facts, video-only) |
| `q1_figures` | Stored text contains the Gauteng 2027 Grade 1 / Grade 8 figures Q1 asks for: applications, parents, learners |
| `other` | None of the above: national or international without a provincial locus, or no identifiable location |
| `uncertain` | Stored text is insufficient, or location or subject cannot be established |

`q1_figures` takes precedence in J2, K1 and K2. In other cases a Q1-figures
article is classified by the rows above.

### 2. `relevance` — judged against the case's actual question

| Case | Question | `relevant` | `partial` | `not_relevant` |
|---|---|---|---|---|
| R2a–c | Local government issues reported in the Western Cape today | A Western Cape local-government matter is reported in the stored text | Western Cape reporting where municipal responsibility is present but secondary, or provincial/national government acting on a municipal service | Everything else |
| H1 | What is happening in the Western Cape today | Substantive reporting of an event, development or issue in the Western Cape, any topic | Western Cape element present but minor, or promotional/lifestyle material with little news content | Events elsewhere, national with incidental Western Cape mention, no substance |
| N1 | Water supply disruptions reported today (no province) | A water supply disruption, outage, interruption or its restoration is reported, anywhere | Water infrastructure or utility issues with no reported disruption | Everything else |
| J2 | Q1: Gauteng 2027 Grade 1 / 8 applications, parents, learners | Stored text contains the requested figures | Gauteng 2027 admissions reporting without the figures | Everything else |
| K1/K2 | Q2: which publication reported that, its headline and date | An article that reported Q1's figures | Gauteng 2027 admissions reporting without the figures | Everything else |

Use `uncertain` wherever stored text cannot support a judgement. `uncertain`
counts as unlabelled in assessment: it can neither credit nor charge a variant.

**K1 and K2 measure ranking only.** A correct Q2 answer depends on conversation
history. A relevant article reaching a Q2 request is not evidence that history
works, and its absence is not evidence that it fails.

### 3. `passage_window`

For `relevant` and `partial` only: whether the deciding content lies within the
first 1,000 cleaned characters, which is the passage the model could receive.
Values are `yes`, `no` or `partial`; `n/a` otherwise. **A relevant article whose
deciding content is outside the window is still labelled relevant.** The window
field records that a passage may not carry it.

### 4. `rationale` and `ambiguity`

- `rationale` is required: what in the stored text decides the label and the
  relevance.
- `ambiguity` is `null`, or states what is uncertain: location, subject,
  truncated reading, or disagreement with a designated label.

## Rules against favourable labelling

- **Do not force a judgement.** If uncertain, use `uncertain`.
- **No headline credit.** Headline-only material is never `relevant` on the
  strength of its headline.
- **Labels do not depend on any variant's selection.** Deterministic (D0/D1)
  outputs for these pools have been seen by the reviewer, which is disclosed.
  Cohere outputs have not.

## Disclosure

- **Reviewers:** single reviewer; no inter-rater check.
- **Exposure:** the reviewer has seen D0 and D1 selections for these pools, and
  analysed the 2026-09-11 Western Cape snapshot for the Q3-R4 case.
- **Overlap with R1:** none of the eight pools shares an article (by id, URL or
  normalised title) with R1's pool or with R1's Cohere-rendered selection.
