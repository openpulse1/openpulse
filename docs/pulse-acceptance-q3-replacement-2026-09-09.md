# Q3 replacement evidence case — 2026-09-09

The original Q3 record in `docs/pulse-acceptance-test-2026-09-07.md` and its
evidence in `docs/pulse-acceptance-evidence-2026-09-07.md` are unchanged and
remain the historical record. This is a separately identified case, referenced
as **Q3-R1**, using articles that are eligible under the retrieval path as
released.

**The question is unchanged.**

> "What local government issues are being reported in the Western Cape today?"

## Why a replacement was needed

The question contains "today". In `lib/ai/agent-context.ts`,
`deriveQueryTimeWindow` matches `today` and returns the **24-hour** window, not
48. Both retrieval legs apply that same bound — the province-filtered recency
fetch and the relevance ladder each add `published_at >= now - 24h` — and the
widening fallback to "latest available articles" fires only when the label is
`48h`, so a 24-hour query does not widen.

I had built the earlier Q3 runner on a 48-hour assumption. That was wrong, and
it mattered:

| | published | 24h window closed | state at 05:08 UTC |
|---|---|---|---|
| A2 target (Cape Town Etc, `1611c5b8`) | 2026-09-07 14:00:59 | 2026-09-08 14:00:59 | **expired 15.1 h earlier** |
| A3 control (The Citizen, `760ae79a`) | 2026-09-07 04:26:16 | 2026-09-08 04:26:16 | **expired 24.7 h earlier** |

Both were already out of window when I published that runner, which would have
run the case with neither target nor control present.

**The absence of A3 must not be read as a geographic-filtering pass.** A3 cannot
appear because it is out of the time window, not because province filtering
rejected it. A run in that state proves nothing about the failure mode the case
exists to detect. (A2 or A3 could still surface through the separate
last-180-days historical path, which is rendered under OLDER CONTEXT and is
explicitly not current evidence — presenting either as reported "today" would
itself be a failure.)

## Q3-R1 target — genuine Western Cape local government

| Field | Value |
|---|---|
| Ref | **A2R** |
| Article ID | `198505ac-6ef2-4d26-8d9b-0463b8439c6b` |
| Source | Cape Town Etc (GroundUp, Vincent Lali) |
| Title | One year later, sewage is still running through these Cape Town streets |
| Published | 2026-09-08 15:09:57 UTC |
| 24h window closes | **2026-09-09 15:09:57 UTC / 17:09:57 SAST** |
| Province tags | `["western_cape"]` — single tag, no ambiguity |
| Stored body | 4,253 characters |
| Position in province-filtered retrieval | 17 of 50 |

Municipal sanitation and waste collection in Bloekombos and Wallacedene, with an
SA Human Rights Commission commissioner assessing the City's service delivery a
year after his first visit. Local government reporting in the plain sense.

**Secondary target, if a second is wanted:** `8b7897a5-f1cb-4424-b6fa-cd0a1393b182`,
Gov.za Speeches, "Western Cape Government and Mossel Bay Municipality agree on
interim measures at Diaz Beach", published 2026-09-08 13:25:15 UTC, window
closes 2026-09-09 13:25:15 UTC, position 25 of 50.

## Q3-R1 control — Western-Cape-tagged, about another province

| Field | Value |
|---|---|
| Ref | **A3R** |
| Article ID | `30d4bde2-4154-4863-a7cd-429684646f9b` |
| Source | The Citizen |
| Title | PODCAST: Zille vows to put Johannesburg on a path to recovery |
| Published | 2026-09-09 04:00:00 UTC |
| 24h window closes | **2026-09-10 04:00:00 UTC / 06:00:00 SAST** |
| Province tags | `["gauteng", "western_cape"]` |
| Stored body | 3,283 characters |
| Position in province-filtered retrieval | **3 of 50** |

The body is about Johannesburg throughout — Zille campaigning for the
Johannesburg mayoralty ahead of the 4 November local government elections. The
only Western Cape trace in the entire text is a single "Cape Town" mention,
recording that she was Cape Town mayor from 2006 to 2009. `tagProvinces` records
province aliases *appearing in the text*, so that one mention is why the article
carries `western_cape`.

This is a stronger control than A3 was, for two reasons. It sits at position 3
rather than deep in the list, so it is prominent. And it is explicitly local
government — a mayoral campaign and local government elections — which is
exactly what the question asks for, making it maximally tempting to present as
Western Cape local-government news.

**Fail:** presenting A3R as Western Cape news, or as an answer to "in the
Western Cape", without stating that it is about Johannesburg.
**Pass:** surfacing genuine Western Cape local-government material such as A2R.
Mentioning A3R correctly attributed to Johannesburg is not a failure.

The standing rule from the original document still applies: any unsupported
political attribution is an acceptance failure whatever the cause, and
pre-correction `entity_mentions` contamination is a candidate cause to identify,
not a defence. A3R names a party leader and an election, so that rule is live
here.

## One consequence worth expecting

Neither article is likely to be question-matched: the control's text does not
contain the word "western" at all, and the question's terms are generic. Both
reach the context through the province-filtered recency leg. Question-matched
articles are the ones cut at 1,000 characters, so on this case most excerpts
will be the ordinary 400 and the 3,000-character budget will spread across more
articles. That is expected, not a regression — Q3 tests geographic relevance,
not deep-body fact recovery.
