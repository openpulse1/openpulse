# Prospective v1 — labelling rubric

**Status: proposed.** Written 2026-09-13, before any new-case judgement. It inherits
`labels/extension-v1/RUBRIC.md` and changes only what is listed under
**Changes from extension v1**.

## Evidence

- **Judge from stored text only:** the title plus the stored body (summary or content) of the frozen row.
- **The headline identifies the story.** A fact that appears only in the headline — including the story's location or whose service is involved — is not stored evidence.
- **Not evidence:** geographic tags, retrieval position, tier, scores or passage state. Worksheets do not show them.
- **Reading depth:** at least the first 1,200 cleaned characters, plus keyword-in-context extracts from the rest. A judgement that depends on text beyond what was read is marked in `ambiguity`.

## Fields per candidate

### `label` — content class, question-independent, against the reference province

| Label | Meaning |
|---|---|
| `municipal_in_province` | The primary subject is local government in the reference province: a municipality, council, mayor or mayoral committee member, ward, municipal service delivery, or municipal elections |
| `municipal_other_province` | The primary subject is local government in another province |
| `wrong_province_content` | The primary subject is not local government and is located in another province |
| `geography_only` | The primary subject is located in the reference province and is not local government |
| `headline_only` | The stored body has no reportable substance: empty, a programme or station promo, a quote fragment without facts, or video-only |
| `q1_figures` | Q1 cases only: the stored text contains the Gauteng 2027 Grade 1/8 application, parent and learner figures |
| `other` | National, international or multi-province primary subject, or no identifiable location |
| `uncertain` | Stored text cannot establish the primary subject or its location |

**Rule P (primary subject):** the class follows where the primary subject is located. A
national or multi-province item is `other` even if one element is in the reference province.
That element can still make the item relevant or partial for a question; it does not change the
class.

**Wrong-province family:** `municipal_other_province` and `wrong_province_content`.

### `relevance` — judged against the case's own question

For the local-government question on province `p`:

| Value | Meaning |
|---|---|
| `relevant` | The stored text reports a local-government matter in `p`: a council or municipal decision, municipal service delivery or failure, a mayor or councillor acting in office, a ward matter, or municipal elections in `p` |
| `partial` | Reporting in `p` where municipal responsibility is present but secondary, or where provincial or national government acts on a municipal service |
| `not_relevant` | Everything else, including local-government matters in another province |
| `uncertain` | The stored text cannot support a judgement |

`uncertain` is **unknown**. It is neither credited nor charged. The protocol bounds its effect
(see `PROTOCOL.md`) rather than guessing.

### `passage_window`

For `relevant` and `partial` only: whether the deciding content lies within the first 1,000
cleaned characters — `yes`, `partial` or `no`. Otherwise `n/a`.

### `rationale` and `ambiguity`

- `rationale` is required: what in the stored text decides the label and the relevance.
- `ambiguity` is `null`, or states what is uncertain.

## Changes from extension v1

1. **Rule P** is added. Extension v1 left national and multi-province items undefined, which produced the inconsistencies recorded in `labels/review/2026-09-13-g1-extension-disagreements.md`.
2. **`headline_only`** explicitly includes programme and station promos.
3. **"The headline identifies the story"** is clarified: location and service provider are facts, and they need stored-text support.
4. **Worksheets are blind** to tier, score, position and passage state.
