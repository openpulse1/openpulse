# Geography audit rubric — geo-eligible-ranking-v1

Recorded 2026-09-13 **before any audit judgement**; its SHA-256 goes into
`manifest.json` first. It governs a separate audit record,
`judgements.json`. Topic labels — original, extension v1 and prospective v1 —
are neither read to decide geography nor changed.

## Purpose and unit

**The question:** does the classifier's geographic eligibility (`primary` or `shared` qualifies for the experimental local pool; `incidental` or `none` does not) agree with where the reported event or issue occurs?

**Unit of count:** an **article–query-province pair**. The same article may be local for one question and not another.
- **Article-level facts** are judged once per article and apply to every pair.
- **Pair-level views** are judged per province.
- **Scope:** all province-scoped frozen pools: R1, R2a–c, H1, G1, J1, J2 and the eight prospective pools. Excluded:
  - synthetic pools, whose geography is constructed;
  - pools whose question names no province (N1, K1, K2), which the experiment leaves unchanged.

## Evidence

- **Stored text only:** title plus stored summary or content, as frozen. No browsing, no production read, no model call.
- **Two views, judged separately:**
  - **Classifier view:** exactly what `classifyGeoFocus` reads. That is the title plus the first 400 cleaned characters of the summary, or of the content when the summary is empty.
  - **Full view:** the complete stored article.
- **Not evidence of location:**
  - the publisher's location or name;
  - an organisation's name, even when it contains a place (a club, company or university named after a city);
  - a dateline;
  - an author's affiliation or a person's past role;
  - related-link lists, boilerplate, and places in comparisons or quoted asides.
- **Place knowledge.** A place locates an event when the stored text names its province, or when the place is a widely known, unambiguous South African metro or town. Places located by the reviewer's own knowledge are flagged `reviewer_place_knowledge`. When the place is ambiguous or obscure and the text does not name the province, the judgement is `uncertain`.

## Article-level fields

| Field | Values |
|---|---|
| `event_provinces` | Province codes where the reported event or issue occurs. Empty when national, international or uncertain |
| `scope` | `single_province` · `multi_province` (distinct reported events or issues in each listed province) · `national` (a country-wide subject with no province-specific event, including national policy, statistics and forecasts) · `international` · `uncertain` (stored text cannot establish location) |
| `acting` | Which government or institution acts, and at what level: `municipal`, `provincial`, `national`, `court`, `police`, `party`, `private`, `none`, `uncertain`, with a province where one applies. Informational: a national body acting in a province still places the event in that province |
| `incidental_places` | Places present only in a non-locating role: `dateline`, `affiliation`, `past_role`, `related_link`, `name`, `comparison`, `quote_aside`, `boilerplate` |
| `borderline` | `null`, `venue_only` (a national or international event held at a venue in a province, counted as occurring there), or `per_province_sections` (a national product with a line per province, counted as national) |
| `reviewer_place_knowledge` | `true` when location rests on the reviewer knowing where a named place is |
| `rationale` | Required |

## Pair-level fields

| Field | Values |
|---|---|
| `lead_view` | `supports_local`: the classifier input itself locates the event or issue in the queried province. `does_not_support`: it locates it elsewhere, or mentions the province only in a non-locating role. `uncertain`: it cannot locate it |
| `full_view` | `supports_local` if the queried province is in `event_provinces`; `does_not_support` if the scope is known and it is not; `uncertain` if the scope is uncertain |

## Outcomes

| Classifier | `full_view` = supports_local | does_not_support | uncertain |
|---|---|---|---|
| `primary` / `shared` (eligible) | `correct_eligible` | **`false_local`** | `uncertain` |
| `incidental` / `none` (not eligible) | **`missed_local`** | `correct_ineligible` | `uncertain` |

## Failure mechanisms (errors only)

Record one primary mechanism, plus any that contributed.

| Mechanism | Applies when |
|---|---|
| `classifier_role_blind` | A classifier mistake. The classifier input contains an alias of the queried province only in a non-locating role — name the role — and the classifier counted it as location |
| `missing_place_knowledge` | The place that locates the event is inside the classifier input but absent from the gazetteer, so the classifier could not see it |
| `input_window_limitation` | The locating information lies only outside the classifier input. The classifier is not expected to have recognised it |
| `upstream_tagging` | The province tag that put the article in the pool, or turned `none` into `incidental`, is itself unsupported by the stored text, and that tag decides the classification |
| `ambiguous_source_text` | Only with an `uncertain` outcome: the stored text does not settle location |

**Precedence:**
- **`false_local`:** `classifier_role_blind` when a non-locating alias produced eligibility; otherwise `missing_place_knowledge`; otherwise `input_window_limitation`.
- **`missed_local`:** `missing_place_knowledge` when a locating in-province place is in the input but unknown; otherwise `input_window_limitation`; otherwise `upstream_tagging`.

**Observation, not an outcome.** An article carrying the queried province's tag with no in-province connection anywhere in its stored text is recorded as `upstream_tag_unsupported`, whatever its eligibility outcome.

## Limits

- One reviewer.
- The reviewer has already seen these pools, their topic labels, D1 selections and the exclusion trace. That exposure applies especially to Mangaung (`8ca27cae`) and Kouga (`0b678220`), which are observed diagnostic cases.
- The pools are small and drawn from four instants. **Counts describe this sample only; they are not an estimate of production-wide accuracy.**

## Addendum 1 — recorded after 14 article judgements, before any affected article was judged

**Gap found.** A national product can name the queried province in its classifier input as one area of a country-wide subject — for example, a national weather forecast listing provinces. That is a locating mention, but of a national subject, not of a province-specific event. No mechanism above describes it.

**Added mechanism, for `false_local` only:**

| Mechanism | Applies when |
|---|---|
| `national_scope_mention` | The classifier input names the queried province as part of a national or multi-area subject that the full view judges `national` (`borderline: per_province_sections` or otherwise), and no province-specific event is reported |

**Precedence:** after `classifier_role_blind`, before `missing_place_knowledge`.

**Effect on earlier judgements:** none of the 14 articles judged before this addendum is national with a province named in its lead, so none changes.

## Addendum 2 — recorded after 208 article judgements, before the affected article was judged

**Gap found.** A gazetteer alias can match text that does not refer to the place at all: "the Northern Cape town" contains the case-insensitive, word-bounded string "Cape town". That is not a place in a non-locating role, so `classifier_role_blind` does not describe it.

**Added value for the eligibility role, and mechanism, for `false_local` only:**

| Mechanism | Applies when |
|---|---|
| `alias_collision` | The only classifier-input match for the queried province is an alias string that does not refer to the aliased place (role recorded as `not_a_reference`) |

**Precedence:** first, before `classifier_role_blind`.

**Effect on earlier judgements:** a scan of every classifier-input alias match found one collision, in an article not yet judged. None of the 208 earlier judgements changes.
