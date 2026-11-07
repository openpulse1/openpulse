# OpenPulse roadmap and experience reference

> Navigation correction, 17 October 2026: the authoritative consolidated planning
> edition is [Roadmap v2.4](roadmap-v2.4/OpenPulse-Roadmap-v2.4.txt), dated
> 19 September 2026, with its [HTML rendering](roadmap-v2.4/OpenPulse-Roadmap-v2.4.html).
> The recovery text below is preserved as a historical v2.3 discussion record;
> its statements that v2.3 "remains authoritative" are superseded by v2.4.
> Use [CURRENT-STATE.md](../CURRENT-STATE.md) for implementation status and
> [SESSION-HANDOFF.md](../SESSION-HANDOFF.md) for the current work order.
> No roadmap content or phase sequence is changed by this notice.

Recovered and checked against the recorded discussion on 2026-09-14.
This is a navigation and decision reference, not a new roadmap version, release
approval, or current implementation-status audit. The founder-supplied canonical
v2.3 document remains authoritative. Do not infer phase definitions from old
directory names or use historical model names as current configuration.

## Sources

Recorded discussion file:
`/home/lunga/.codex/sessions/2026/09/11/rollout-2026-09-11T07-23-21-01a08eeb-a013-7101-9939-1e0b24cb0adc.jsonl`

- Line 20324: founder-supplied canonical v2.3, especially sections 05, 11-13,
  22 and 23. Message-text SHA-256:
  `aae1ca6983b75824b5c38f67a89dbdd184407dc42907d210ef6b90b1b6af074c`.
- Line 1906: founder-supplied product and design-system background.
  Message-text SHA-256:
  `6423205ba83640169a0cffc9a376aa95e68a3aa048a1b33e27d625fb287fb382`.
- Current founder direction, 2026-09-14: finish through Phase 4, including
  intermediate additions, then internal testing. Offline engineering regression
  checks continue during implementation and are not that testing milestone.
- Current founder request, 2026-09-14: retain onboarding and UI-refresh work in
  planning and persistent reference material.

Hashes cover concatenated text blocks of each recorded message, UTF-8, joined
with a newline. Historical counts, prices, provider availability and completion
claims require fresh verification before operational use.

## Build order

| Phase | Definition |
| --- | --- |
| Pre-phase | Security and architecture baseline |
| 0.5 | Intelligence infrastructure, introduced progressively |
| 1 | Knowledge architecture migration and harness validation |
| 2 | Spatial foundation |
| 3 | Canonical intelligence ingestion |
| 3.5 | Curated Twitter/X account ingestion |
| 3.6 | Party statements |
| 3.7 | Entity discovery and enrichment |
| 4 | Election Intelligence |
| 5 | Analytical memory |
| 6 | Political event memory |
| 7 | Verified Intelligence: retrieval assurance and cognitive infrastructure |
| 8 | Intelligence layer |
| 9 | Institutional reports |
| 10 | Dashboards |

The source marked 1 and 2 complete and 3 active at its recorded snapshot;
this reference does not certify their current state. Phase 4 is NOT entity
discovery despite the older files under `docs/phase-4/`. Do not silently move
Phase 7's full verification architecture into today's agent repairs.

## Intermediate additions

### 3.5: Twitter/X

- Bounded, founder-curated network of 150 South African political accounts.
- Official parties, political actors, journalists and commentators have distinct
  source authority, factual reliability and leading-indicator roles.
- Immutable account identifiers, incremental timelines, overlap fetching,
  deduplication, native post metadata and directed interaction records.
- Replies, quotes, mentions and retweets are observations, not inferred support,
  hostility or political alliance. No general-public sentiment claims.
- Bounded quote-chain enrichment, engagement sampling, profile snapshots, trend
  cross-reference and a reviewed candidate queue; no automatic account promotion.
- Recorded provider: TwitterAPI.io; monthly target <= USD 13, intervention at
  USD 14 and ceiling USD 15. These are design limits, not spend authorization or
  verified current pricing. Optional enrichment yields before core ingestion.
- Roadmap direction: Twitter/X-only Social surface; Bluesky deprecated. Do not
  mistake that direction for confirmation that removal has been implemented.

### 3.6: Party statements

- Dedicated `party_statements` and `party_feed_sources` structures, not ordinary
  articles or document chunks entering the sentiment pipeline.
- Never feed sentiment-score computation or narrative-shift detection. A party's
  own publicity must not inflate the signal sold as third-party coverage.
- Retain party/entity, title, content, source URL, publication and ingestion
  times, ingestion method, content hash and URL uniqueness.
- Primary surface: Elections page, chronological plain rows grouped by party,
  dated and sourced, distinct from third-party sentiment.
- Secondary surface: a dedicated retrieval path for explicit questions about
  party positioning or statements. Not ambient context for general questions.
- Not surfaced through the sentiment-based Dashboard, Entities or Narratives.
- Statement authority establishes what a party said, not that its claims are true.
- Recorded RSS group: ActionSA, FF Plus, IFP, EFF, MK Party, BOSA, Al Jama-ah,
  ACDP. Recorded Firecrawl group: ANC, DA, Rise Mzansi, GOOD, UDM, Patriotic
  Alliance. Recheck feed availability and permissions before implementation.
- Latest known statement by party/topic is not semantic supersession; automatic
  determination that a statement replaces another is deferred.

### 3.7: Entity discovery and enrichment

- Search internal entities, aliases, articles, knowledge, parliamentary records,
  statements and events first. Controlled external research follows insufficient
  internal evidence, not every request.
- Explicit-query research and significance-triggered background enrichment are
  separate modes. Advanced automation matures in Phases 5-7.
- Stage jobs, candidates, source evidence and append-only profile versions.
  External search results never write directly into canonical entities.
- Resolve identity using roles, affiliations, geography, dates, aliases and
  corroborating sources, not name similarity alone.
- States: established, provisional, live_researched, unresolved.

### 4: Election Intelligence

Permanent structured subsystem for national, provincial, local and by-elections,
not a one-off 2026 page. Results, contests, parties/candidates and election events
belong in a purpose-built schema, joined to geographic boundaries, not fuzzy
document retrieval. Preserve history, official-source validation, turnout and
cross-cycle comparison, candidate changes and coalition events. Increased election
collection frequency is an operating mode, not another phase.

## Onboarding and workspace experience

Source: v2.3 section 22. This is a planned experience, not a claim the current
onboarding already implements it.

1. Allow skip-and-return, editable defaults and progressive guidance; avoid a
   long forced tour or manual explanation of every screen.
2. Capture organisation, role, customer type and intended use. Distinguish
   Analyst personal workspaces from Professional/Enterprise organisations and
   API-only onboarding.
3. Collect parties, politicians, institutions, provinces, municipalities, policy
   topics and election interests to personalise the dashboard and watchlists.
4. Set up an initial watchlist, alert urgency and delivery channels.
5. Offer entitled notification preferences: in-app/email alerts, briefs, digests
   and event-triggered notifications.
6. Give role-relevant example questions and distinguish standard queries from
   verified deep analysis only when those capabilities actually exist.
7. Completion means reaching a real useful intelligence result, not merely
   submitting a form. Track completion, skipped steps, interests and time to
   first result.
8. Organisation administrators invite colleagues, assign roles and allocate seats.
   Owner, Administrator, Analyst and Viewer roles must be enforced server-side.
   Invitations need expiry, revocation, reissue, seat checks and audit records.

Personalisation never grants authorisation. Preserve approval and tenant checks;
do not silently change registration, access or identity-provider settings as part
of a visual refresh.

## UI refresh and established design direction

The founder wants the UI refresh retained in the work plan. The recovered design
discussion describes a v2 overhaul as already completed at that historical point.
I did not find a separate detailed scope or agreed timing for a subsequent refresh
in the searched conversations. Do not invent a new phase or mark it complete.

Retain the recovered direction when scoping that work:

- Dense professional political intelligence, not a generic news/chat dashboard.
- Information hierarchy over decoration; tables and plain rows for data.
- Restrained accent colour, recorded as a 90/10 rule: active navigation, primary
  actions and genuine critical alerts, not decoration on every row.
- Small status dots and plain text instead of pervasive coloured badge pills.
- Avoid decorative left borders, nested cards, oversized radii and excessive
  animation.
- Clear typography hierarchy and monospace numerical data; use the established
  shared `--op-*` tokens and both dark and light themes.
- Recorded references: Bloomberg Terminal, Reuters Eikon, Palantir Gotham, Linear.
- Integrate genuine new workflows such as party statements and elections; never
  present placeholders or planned capabilities as live functionality.

This record authorises documentation only. It does not initiate a redesign.

## Other commercial additions and timing

These are progressive capabilities, not additional numbered phases and not all
prerequisites to internal testing after Phase 4:

| Capability | Roadmap placement |
| --- | --- |
| Onboarding and preferences | Before broad commercial rollout |
| Organisations, invitations and roles | Professional/Enterprise readiness |
| Billing, entitlements, seats and usage | Before scalable self-service sales |
| Saved conversations, research and bookmarks | Alongside Phase 5 memory and Phase 9 reports |
| Reports, scheduling and controlled sharing | Reporting and memory work |
| Notifications and delivery controls | Existing alerts, extended with reports/memory |
| API keys, developer documentation and webhooks | Phase 7 and Enterprise readiness |
| Audit, retention, exports/deletion, SSO and support access | Enterprise readiness; security foundations earlier |
| White-label administration | Contracted customer only, not speculative build |
| Support, feedback and release communication | Progressive commercial operability |

Keep customer-saved material separate from platform analytical memory. Apply
entitlements server-side. Show relevant usage and evidence-support states without
exposing credentials, hidden reasoning or sensitive internals. Feedback does not
automatically add a feature to the roadmap.

## Continuation rules

Do not declare the product ready for rollout because an agent test passes.
Keep routine offline verification moving while respecting phase order. Explicit
release, spending, production-write and permission gates remain separate from
ordinary implementation decisions. Future substantive roadmap changes belong in
a clean canonical revision, with implementation runbooks kept separate.
