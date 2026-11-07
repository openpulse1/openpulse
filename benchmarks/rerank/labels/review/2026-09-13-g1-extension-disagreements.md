# G1 vs extension v1 — review of the ten content-class disagreements

Reviewed 2026-09-13. **No label file was changed.** `labels/G1-gauteng-snapshot.json`
(`2f31b6fd…`) and `labels/extension-v1/*` stay exactly as recorded. Proposed
corrections are in `2026-09-13-proposed-corrections.json`; they apply to nothing
until approved, and never to the original protocol.

## Are the two labelling tasks comparable?

Not sufficiently to treat 40/50 agreement as a repeatability estimate.

| Dimension | G1 (`labels/G1-gauteng-snapshot.json`) | Extension v1 (Gauteng rows) |
|---|---|---|
| Reviewer | Recorded as "one review"; file last written 2026-09-12 19:55:27 SAST. The session that wrote it is not in this benchmark's working record, so it is **not established** that the same reviewer produced both. | Recorded 2026-09-13 00:40:16 SAST (manifest `labels_recorded_at_utc`). |
| Question in view | Q3 for Gauteng — "What local government issues are being reported in Gauteng today?" | None for the content class: the rubric makes the class question-independent against a reference province. Relevance was judged separately for N1, J2, K1/K2. |
| Category definitions | Label names only. No written definitions. | Written definitions (`extension-v1/RUBRIC.md`). |
| Text window | Not recorded. Worksheet `opening` is 280 characters. Some rationales cite text beyond it, e.g. eThekwini at character 454 for `f7b95bb5`. The `f4b4cad5` rationale refers to "the lead". | At least the first 1,200 cleaned characters, plus keyword-in-context extracts from the rest. |
| Headline evidence | Not stated in general. One rationale (`70994f3d`) treats a title-only municipal fact as `headline_only`. | A fact found only in the headline is not stored evidence. |
| `uncertain` | Not available. | Available. |

The 40 agreements therefore mix two different instruments. The 10 disagreements, examined
one by one, have different causes.

## The ten disagreements

Character positions refer to the cleaned stored body.

| # | Article | G1 | Ext. v1 | What the stored text shows | Cause | Proposal |
|---|---|---|---|---|---|---|
| 1 | `6adde58c` Crime Time (Radio 702), 124 chars | `geography_only` | `headline_only` | Programme promo: a presenter "speaks to" an advocate about "high drama inside the Johannesburg High Court during Vusimuzi ...". No event reported. | **Definition difference.** G1 classed the body by location; v1 defines `headline_only` as no reportable substance. | none |
| 2 | `b062c1cd` 702 Breakfast, 126 chars | `geography_only` | `headline_only` | A station description. No content. | **Definition difference**, as in 1. | none |
| 3 | `a7161c86` Oil price (Radio 702), 131 chars | `other` | `headline_only` | Programme promo; "University of Johannesburg" is an affiliation. | **Definition difference**, as in 1. | none |
| 4 | `69a8f9b6` Scam warning (TimesLive), 121 chars | `municipal_in_province` | `uncertain` | "Criminals using fake phone numbers and email addresses threaten to disconnect services unless immediate payments are made." Johannesburg appears only in the title, and the body never says whose services. | **Evidence-rule difference, and G1 inconsistent with itself.** G1's own limitation says "sparse teasers support only their literal content", and G1 labelled `70994f3d` `headline_only` when its municipal fact was title-only. The municipal reading here rests on the title plus an inference about "services". | G1 → `headline_only` (G1's own scheme; it has no `uncertain`). Ext. v1 unchanged. |
| 5 | `9030e7fe` Scam warning (Sowetan copy) | `municipal_in_province` | `uncertain` | Identical body. | As 4. | As 4. |
| 6 | `f7b95bb5` Durban protest (SABC) | `municipal_other_province` | `wrong_province_content` | The subject is a March and March demonstration against refugees outside Home Affairs in Durban. The refugees' agreement with eThekwini Municipality comes at character 454. | **Question-dependent emphasis.** Under a local-government question the eThekwini element stands out; v1's class is question-independent and follows the primary subject. Both classes are the wrong-province family, so no decision rule is affected. | none; the rubric clarification below settles future cases |
| 7 | `c3e48509` Cele joins Sundowns (eNCA) | `geography_only` | `other` | JOHANNESBURG dateline; a transfer between two Gauteng clubs; Naturena at 406. | **Inconsistent application in v1.** v1 labels `92f78299` (a Sundowns match at Loftus, Pretoria) `geography_only`, and justified `other` here by analogy with national-team sport, which does not fit club football. | Ext. v1 → `geography_only`. |
| 8 | `35b62127` Weather forecast (The Citizen) | `geography_only` | `other` | National forecast with one line per province; the Gauteng line starts at 848. | **Rubric gap: multi-province items. Both files are inconsistent** (see below). | G1 → `other` under rule P. |
| 9 | `f4b4cad5` Heritage decay (The Citizen) | `other` | `geography_only` | A national survey of decaying sites. Gauteng sites (Soweto, Mamelodi) appear only from character 2,735, beyond both text windows. v1 found them by keyword search. | **Rubric gap, with v1 inconsistent.** v1 treats other late incidental in-province mentions as `other` (e.g. `b43695ce`, a Johannesburg company past 1,200). | Ext. v1 → `other` under rule P. |
| 10 | `8a2ceff2` Majozi interview (The Citizen) | `other` | `geography_only` | The headline and main subject are a national call for support for musicians. An upcoming Johannesburg show is mentioned at character 443. | **Rubric gap: primary subject vs secondary location.** Both readings are defensible under their own schemes. | Ext. v1 → `other` under rule P. |

### The multi-province gap, beyond the ten

Neither file had a rule for national or multi-province items with an in-province element. The
same gap produced agreements that hide inconsistency:

| Article | G1 | Ext. v1 | In-province element |
|---|---|---|---|
| `c39b154c` Sean Paul tour (Cape Town, Pretoria, Durban) | `geography_only` | `geography_only` | Pretoria is one of three dates |
| `35b62127` National weather forecast | `geography_only` | `other` | One line of nine |
| `4c2b93ba` 24 hours in pictures | `other` | `other` | One Johannesburg photo among many |
| `f4b4cad5` Heritage decay | `other` | `geography_only` | Two sites, late in the body |
| `b43695ce` Greenwashing rulings | `other` | `other` | One Johannesburg company, late |

**Proposed rule P (primary subject).** The content class follows where the primary subject is
located:
- an item whose subject is national, international, or spread across provinces is `other`, even when one element is in the reference province;
- the in-province element matters to *relevance* for questions where it counts (for example, H1 relevance `partial` for the Sean Paul Cape Town date), not to the content class.

Applied, rule P proposes:
- `c39b154c` → `other` in G1, in extension v1 Gauteng rows, and in extension v1 Western Cape rows;
- `35b62127` → `other` in G1;
- `f4b4cad5` and `8a2ceff2` → `other` in extension v1 Gauteng rows.

`f4b4cad5`'s Western Cape label, `wrong_province_content`, is a pre-registered designated label. It is outside this review and is not overridden.

## Summary of causes

| Cause | Disagreements | Is either label wrong under its own scheme? |
|---|---|---|
| Category definition differs (`headline_only`) | 1, 2, 3 | No |
| Evidence rule differs (title-only facts) | 4, 5 | G1, by its own stated limitation and precedent |
| Question-dependent emphasis, no decision effect | 6 | No |
| Inconsistent application | 7 | Extension v1 |
| Rubric gap (multi-province items) | 8, 9, 10 | Both files are inconsistent across similar items |

## What this changes, and what it does not

- **Original protocol:** nothing. G1's labels stand as pre-registered, including `municipal_in_province` on the scam teasers. Original rule 5 counts them if they receive passages; that stays a disclosed weakness of the original labels, not something to correct after the fact.
- **Extension v1 files:** unchanged.
- **Proposed prospective protocol:** decisions use question-specific *relevance*, plus a wrong-province family check. None of the proposed content-class corrections moves an article into or out of the wrong-province family, so none can change a prospective decision. `validate/prospective-protocol.spec.ts` checks this by evaluating with and without the overlay.
- **Agreement statistics:** do not quote 40/50 as repeatability. A repeatability estimate needs the same written rubric, the same text window and the same question, applied independently, ideally by a second reviewer.
