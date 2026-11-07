# Variant dateline-lead-v1 — definition

**Status: offline, benchmark-only, separately versioned. Not active anywhere and not approved.**
- **Code:** `src/experiments/dateline-lead-v1.ts`.
- **Tests:** `reproduction.spec.ts` (run first, against the existing classifier) and `variant.spec.ts`.
- **Run:** `npm run -s experiment:dateline`.
- **Not changed:** production code (`lib/`), the geography audit's results.

## 1. The path it changes

`classifyGeoFocus` (`lib/ai/agent-context.ts:593`) builds a lead and asks the gazetteer which provinces it names:
1. `body = (clean(summary, 400) || clean(content, 400)).slice(0, 400)`, where `clean` strips markup and collapses whitespace.
2. `lead = title + " " + body`.
3. `tagProvinces(lead)` — word-bounded, case-insensitive aliases (`lib/geo/tagger.ts`).
4. The queried province named → `primary` (or `shared` if another province is also named). Otherwise tagged → `incidental`, else `none`.

**The gazetteer is role-blind.** "JOHANNESBURG -" in a newsroom dateline counts exactly like "residents of Johannesburg". The audit found 13 eligible pairs whose only lead mention is a dateline: 9 judged false local, 4 uncertain.

**The same classifier also sets** narrative-shift locality (`:490`) and article-signal applicability (`:1383`). The benchmark's frozen `context_template` carries those values as D1 computed them, so this variant measures evidence tiers and delivery only.

## 2. What the variant does

Inside the already-cut 400-character body, a **recognised dateline's place is replaced by spaces of the same length**. The lead is then classified exactly as before.

**Consequences, each tested:**
- **Title never touched.** A place in the title still counts.
- **Other mentions still count.** A place named anywhere else in the title or 400-character body still counts, including the same place written again in ordinary text.
- **Window unchanged.** The cut happens first and nothing is removed, so no later text enters the window and no offset moves.
- **Everything else unchanged:** rows, upstream `province_tags`, the gazetteer, pool membership, ranking rules, provenance, the candidate limit and both budgets.
- **Replica proven equal.** With no recognised dateline, the variant's classifier equals production's on every frozen row and every province.

## 3. The supported format (only one)

```
BYLINE_TIMESTAMP SP CAPTION? PLACE SP DASH SP NEXT

BYLINE_TIMESTAMP  d{1,2}/d{1,2}/d{4} SP DASH SP d{1,2}:d{2}
CAPTION           0–200 characters, containing no other dateline shape
PLACE             1–3 upper-case words, at least 3 letters in all, forming a maximal upper-case run;
                  WORD = [A-Z][A-Z'’]*(-[A-Z][A-Z'’]*)*, not followed by a lower-case letter
DASH              "-" (U+002D), "–" (U+2013) or "—" (U+2014)
SP                exactly one space (cleaning has already collapsed whitespace)
NEXT              an upper-case letter, a digit, or an opening quotation mark
```

- **Inside the window.** The whole match, including `NEXT`, must lie inside the 400-character body.
- **One per body.** At most one dateline is recognised: the first shape after its timestamp.
- **The place need not be a gazetteer place.** Blanking a non-gazetteer place changes nothing and is reported as recognised.

**Why the byline timestamp is required.** An upper-case word followed by a dash at the start of copy can also be a kicker, a label or an acronym. In the 331 frozen rows, every dateline-shaped token follows a `date - time` byline, either at once or after a photo caption of 23–184 characters. The timestamp is the structural evidence that the token is a dateline. A place at the start of a body, with no timestamp, is left unchanged and reported.

**Caption allowance.** Up to 200 characters fits every observed caption. It is reported separately (`caption_chars`), so a reviewer can reject the caption allowance and keep only the immediate form.

## 4. Left unchanged and reported as ambiguous

| Reason | Shape |
|---|---|
| `no_byline_anchor` | A dateline shape with no preceding byline timestamp, including one at the start of the body |
| `caption_too_long` | A shape more than 200 characters after the timestamp |
| `not_first_after_byline` | A second shape after the same timestamp |
| `run_too_long` | More than three upper-case words before the dash |
| `unsupported_separator` | Straight after a timestamp: an upper-case run followed by an unspaced or half-spaced dash, a double dash, a colon, a comma (e.g. a date) or an opening parenthesis (e.g. an agency) |
| `mixed_case_after_byline` | Straight after a timestamp: a title-case place followed by a spaced dash |
| `cut_by_window` | Straight after a timestamp: an upper-case run that reaches the end of the 400-character window before its separator and next character |

**Not datelines at all:** bar and colon labels (`WATCH |`, `LIVE |`, `BREAKING NEWS |`, `READ:`), upper-case sentences without a dash, a spaced dash followed by a lower-case word, and runs of fewer than three letters.

## 5. No hardcoding

The module names no publisher, article id, place or question wording; a static scan checks this. Article ids appear only in test assertions about observed cases.

## 6. What it does not address

Names read as places, affiliations, comparisons, national stories that name provinces, alias collisions, missing place knowledge (unknown towns, abbreviations), information beyond the 400-character window, and upstream tags.
