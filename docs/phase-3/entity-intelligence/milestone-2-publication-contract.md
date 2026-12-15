# Milestone 2 publication contract

`entity-publication-m2-v1` is an offline contract. The existing Milestone 1 request,
publisher and receipts are the reference for a future database extension. The current
publisher cannot execute this contract.

## Frozen inputs and row decisions

- The package hash is SHA-256 of the existing publication canonical JSON encoding of the
  payload. The caller pins it independently of the supplied package. The payload also
  pins a canonical snapshot of permanent IDs, types, names, aliases, authority keys, matter
  anchors and active record revision hashes.
- Each candidate carries an HTTPS source URL, archive hash, capture timestamp and record
  locator. An independent archive verifier binds the exact row claim to those bytes and
  identifies revoked receipts. The claim hash covers the kind, payload, source and
  dependency versions. A separate founder decision binds that claim hash and its review
  date. A package hash detects tampering but cannot establish any of that authority.
- Parliament accepts exact, A and B links and uses the existing seven-day directory
  window. The contract applies the same conservative window to the current Cabinet
  directory. The boundary is exclusive, measured from the capture instant. Cabinet
  entries use a passing roster link, an explicitly confirmed existing canonical
  person, or a founder-approved deterministic new person. A captured label hold
  needs its own bound correction.
- Reviewed office facts have an inclusive review-until day in SAST. A review expires at
  midnight SAST starting the following day; the supporting document date does not stand
  in for a capture instant. A suspended office holder remains suspended in the historical
  record. An acting appointment has its own status. Commission roles and participation
  require a verified Commission body and a canonical person. A participant's role at
  the Commission does not automatically attach that person to one of its matters.
- A matter needs its own authoritative source claim and all four anchor fields. The anchor
  key uses issuing authority, jurisdiction, record type and the existing normalized
  reference. A review sequence such as `MM1` identifies a review item only. Shared people,
  title and dates establish no anchor. Current dependency and correction targets are
  pinned by record key and revision hash. Supersession requires a passing replacement for
  the same record key.
- Reference data is frozen for comparison. Reuse an authority-bound canonical ID when
  the row agrees. A conflicting claim, duplicated ID or unresolved alias blocks admission.
  A verified authority record with a collision-free proposed ID can plan a new roster or
  Commission identity. An authoritative matter anchor can plan a new matter. Office facts
  and Commission people use existing canonical people. No name collision is resolved by
  silently merging people.

The validator records a stable code for each blocker, so a row can have multiple codes.
It reports success for the whole input only when every row passes. The v1 rehearsal is
accepted for audit only. Its source receipts, reviewed totals and Police review dates are
preserved. Its draft references cannot provide authentic row bindings and its missing
canonical census cannot prove safety. For a future publish, held rows stay in the parent
audit. A separately approved, revalidated subset has its own exact package hash, links to
the parent and includes every prerequisite row. A passing offline row cannot by itself
authorize a write.

### Offline command

```text
npx --no-install tsx scripts/validate-m2-publication.ts PACKAGE.json EXPECTED_PAYLOAD_SHA256 CHECKED_AT OUTPUT.json
npx --no-install tsx scripts/validate-m2-publication.ts PACKAGE.json EXPECTED_PAYLOAD_SHA256 CHECKED_AT OUTPUT.json EVIDENCE.json EXPECTED_EVIDENCE_FILE_SHA256
```

Use absolute paths and an ISO 8601 timestamp with an offset. The optional trusted
evidence file must come from independent offline verification. It contains the frozen
canonical snapshot, verified capture-claim receipts and exact founder decisions. The
command opens local files, writes a new mode-0600 audit and returns nonzero on refusal.
Its explicit clock makes the audit reproducible. A database would use its own clock for
admission.

## Draft RPC and SQL shape

```text
publish_entity_publication(p_request jsonb) -> jsonb
  entity-publication-v2     existing Milestone 1 path
  entity-publication-m2-v1  proposed Milestone 2 path

M2 request
  manifest                  format, package hash, approved parent/subset and evidence hashes
  package_json              canonical UTF-8 payload bytes
  evidence_json             canonical UTF-8 evidence bytes and authoritative receipt references
  expected_canonical_json   freeze of identities, aliases, binding and revision state
```

The proposed storage shape reuses existing keys where their semantics match.

| Record | Key and required bindings |
| --- | --- |
| Canonical identity and register binding | Existing `entities.id` and authority registry identity key. Append `entity_publication_binding_versions` with the receipt hash, identity key and capture version. |
| Office and Commission role version | Proposed append-only fact-version rows keyed by record key and version hash. Reference the canonical person and body where applicable, exact source and founder decision, and the receipt. Store office status, effective dates and review-until date separately. An active revision pointer can advance only from the expected version. |
| Matter and typed participant | Existing unique anchor tuple and `entity_matter_participants` key. Preserve the source record ID and capture hash used to support the role. |
| Correction and dependencies | Append a correction marker keyed by target record key, expected version and correction version. Preserve the old version FK and optional replacement FK. Attach source, review, publication and dependent versions before queueing reevaluation. |
| Receipt | Existing package-hash identity, exact request hash and immutable commit time. Extend with a versioned per-kind result so Milestone 1 receipt clients retain their current fields. |

Proposed order inside one transaction under the existing service-role boundary.

1. Verify the request byte hashes and version. Take the existing publication lock for
   the exact request, then recover an immutable receipt by package hash. Return it for
   an identical request and refuse a changed request under the same hash. A receipt
   replay returns the original result and performs zero new inserts even after expiry.
2. For new writes validate every row again. Match capture and review references to trusted,
   independently verified records and reject revocations. Recheck directory freshness and
   review windows against the server clock after acquiring locks. Reject a legacy
   envelope, gap, label hold, unanchored matter or unresolved row in the approved subset.
3. In a documented lock order, protect canonical owners, aliases, matter anchors and
   revision heads from concurrent writers. Compare the frozen census and expected
   revisions inside the lock. Refuse on drift or ambiguity before any insert. Reuse
   canonical IDs and current proof guards. Add binding versions through the existing
   authority-binding path. Insert approved new identities only when their authority and
   collision checks agree with the locked state.
4. Append reviewed role and Commission fact versions with source and review bindings.
   Add matters through the guarded `store_matter` path with its full unique anchor.
   Insert `entity_matter_participants` only for a separately proven and typed participant
   on a particular anchored matter. Record canonical, source, publication and upstream
   record dependencies in `entity_dependencies` in the same transaction. Preserve
   previous versions and cumulative reads. Keep status and effective dates separate from
   review dates.
5. Apply corrections through append-only revision or retraction records. Compare the
   exact old head before moving it, enqueue dependents through the existing reevaluation
   mechanism and preserve history. A missing or refused prerequisite aborts the complete
   transaction. A retraction across identity or matter types cannot silently reassign an
   old identity.
6. Append a versioned immutable publication receipt with the request hash, commit time
   and counts by kind for inserts, reused records and corrections. Reuse
   `get_publication_receipt` for recovery. The current receipt validates Milestone 1
   counters only, so the internal shape must be extended without changing its existing
   results.

The future implementation needs bounded row counts, explicit RLS and grants, a fixed
search path for privileged functions and exact catalog checks. Before approval, rehearse
first apply, zero-write replay, rollback, concurrent ownership conflict, stale evidence and
correction propagation in the approved isolated environment.

## Admission evidence preparation

`scripts/m2-canonical-snapshot.sql` exports the frozen census from a verified local
restore in a read-only transaction. It includes canonical names, established aliases,
stored name surfaces, authority keys and matter anchors. The 30 November backup has no
Milestone 2 fact revision store. Its revision array stays empty rather than treating
older publication receipts as active Milestone 2 versions.

```text
npx --no-install tsx scripts/build-m2-admission-evidence.ts INPUT.json INPUT_FILE_SHA256 OUTPUT_DIR CHECKED_AT
```

The input object names an absolute `archiveRoot` for the historical evidence and
`rehearsal`, `snapshot` and `founderDecisions` file references. A reference has an
absolute `path` and its independently pinned file `sha256`. An optional `fresh`
reference pins the refreshed `archives.json` written by the directory capture command.
Use a new or empty mode-0700 output directory and an ISO timestamp with an offset.

The builder replays the pinned roster and Cabinet crosswalks from the archived directory
bytes. It requires the replay to match the frozen results and the rehearsal claims. It
emits a new candidate, validator evidence, row-level results and a private founder CSV.
Stale captures receive no capture-claim receipt. Refusing an individual row leaves the
rest of the audit available. A changed pinned file, a changed historical claim or a
founder decision for an unknown claim refuses the build.

The founder file uses version `m2-founder-decisions-v1`. Its `decisions` array binds
`claimSha256`, `reviewedBy: "founder"` and an actual ISO `reviewedOn` date. Its
`crosswalks` array can carry a dated founder approval of the exact retained whole-file
hash, with `kind: "parliament_exact"` or `kind: "cabinet"` and `fileSha256` in place
of the claim digest. A historical crosswalk approval applies to the captured claim it
reviewed. A new capture changes the claim hash. The optional `prior` object pins
the earlier admission `package` and `evidence` files. The builder verifies their
complete claim set against the replayed baseline and checks every prior review
receipt against its exact claim. The captured Parliament directory can change
independently of the frozen spreadsheet. Added and removed source entries go into
the comparison. A lost roster link stays unresolved, and a tier C gap stays held.

The Police facts retain the original verification date and use the later re-verification
date for their founder decisions. The current review window ends at midnight SAST
starting 7 January 2027. A founder decision alone cannot establish a verified capture or
canonical person. The current package supplies no complete capture receipts for these
facts.

```text
npx --no-install tsx scripts/capture-m2-directories.ts plan
npx --no-install tsx scripts/capture-m2-directories.ts apply /absolute/new/archive-directory
```

The plan performs no requests. Applying requires interactive confirmation and separate
founder permission. The command performs at most four requests against the two fixed
official hosts, saves robots before the relevant page, spaces starts by at least two
seconds, and declines redirects. It writes a complete pinned archive index only after
both directory layouts pass.


### Directory review batches and canonical reuse

For a refresh, the builder writes one founder CSV and a machine-readable
comparison. `CARRY_FORWARD` contains dated, previously approved claims where
only the capture hash or capture instant changed. It compares the full record
values, source URL and locator, dependencies, and parsed directory fields without
a normalized name or party shortcut. `EXACT_ROSTER` contains unchanged exact
matches that still need a dated founder decision. A changed row remains outside
both batches and has old and new values in the sheet. Additions and removals in
the Parliament directory are also reported, including people outside the frozen
roster. Other gaps, holds and undated Cabinet claims retain their own sections.

The optional `batches` array in the founder decision file takes
`kind: "CARRY_FORWARD"` or `kind: "EXACT_ROSTER"`, the exact `listSha256`,
`reviewedBy: "founder"` and `reviewedOn`. Each digest is the publication JSON
hash of the sorted array of distinct **new** claim digests. The builder recomputes
the whole list, refuses a changed or empty list, and records the batch provenance
with each expanded decision. A batch approval and an individual decision cannot
both claim the same row.

The optional `identityReuse` array takes `authorityKey`, `entityId`,
`claimSha256`, `canonicalSnapshotSha256`, `reviewedBy: "founder"` and
`reviewedOn`. The builder checks the candidate against the frozen census,
and the validator independently checks that exact reviewed pair. A casing or
alias hit can identify a candidate for review. An unapproved name hit cannot
reuse an existing ID or justify creating a duplicate. Direct official-name
matches and alternate roster-name matches have independent review sections.

The new identity section lists Office and Commission people against the frozen
census. Existing names and aliases, possible roster matches, shared names and
occupied IDs remain visible as holds. Planned IDs are advisory and are kept out
of the canonical census and publication rows. Role claims sharing a proven
Parliament authority use the same proposed roster ID where the census permits it.

### Remaining review gates

The optional `remaining` input object pins three local file references. `receipts`
and `sums` are the proclamation archive's receipt and checksum files. `proposals`
is the founder's matter-anchor CSV. The builder verifies the four original PDF
hashes locally. It uses the host's `/usr/bin/pdftotext` to verify the founding instrument and the latest amendment's
recital in the archived text. Earlier amendments identified only in that recital
are recorded as cited instruments without fabricated capture receipts.

`CABINET` and `DIRECTORY_DEPARTURES` use the same sorted claim-hash approval
format. Cabinet eligibility is computed after the roster has been admitted.
Individual label holds and identity gaps stay outside that batch. An exact
captured label is shown in the sheet, including an empty label. The missing-name
plan checks the census, roster and planned identities. Name variants can hold a
candidate for review but cannot confirm an identity.

The optional `cabinetIdentity` array holds individual founder decisions. Each
decision binds the exact directory profile locator, the unlinked captured row’s
claim hash and the review date. A `member` decision supplies the authority key
of an admitted roster link. A `non_member` decision supplies an existing
canonical person ID and the canonical snapshot payload hash. The resulting
Cabinet row uses `matchType: "founder"` with the corresponding identity. The
capture receipt still binds the unlinked source claim. The founder receipt
binds the identity decision and the enriched claim. Multiple claims to one
profile, roster key or canonical person fail closed, and label holds still
refuse. Cabinet identity decisions confer no office-fact status.

```text
npx --no-install tsx scripts/prepare-m2-cabinet-decisions.ts INPUT.json INPUT_FILE_SHA256 CHECKED_AT OUTPUT.json
```

The converter takes pinned file references for `founderDecisions`,
`confirmations`, `remainingBlocks`, `package` and `evidence`. It checks the
confirmation source hash, profile and passing roster prerequisite before
writing a new founder file. A member confirmation uses the approved roster key
even when the input also lists a census candidate. Binding that census ID
requires a separate roster reuse decision. A non-member confirmation pins its person ID
to the census in the independently validated baseline package.

A `new_person` identity decision pins the exact unlinked claim, profile,
canonical snapshot payload hash and deterministic `proposedId`. The ID comes
from the publication canonical-ID derivation for the Cabinet profile. A census
collision, roster or census name candidate, or duplicate profile or identity
blocks admission. A passing row carries `matchType: "founder"` with the new
canonical ID. Its audit carries `createPerson: true`. Publication must create
that person under the locked census checks before publishing the Cabinet
binding. A name candidate supplies a reason to hold the row for review.

A separate `cabinetLabel` decision pins the exact captured claim and profile
and supplies the founder’s office and portfolio. The applied row adds
`founderLabel` while preserving the captured `listedOffice`, `office`,
`portfolio` and `hold`. The capture receipt still verifies the original claim.
A minister or deputy minister needs a portfolio. The validator clears a held
label only after checking its founder decision and keeps the identity gate
independent. A corrected Police label is directory data. Acting and suspended
status come from the separate Police office facts.

```text
npx --no-install tsx scripts/prepare-m2-cabinet-closeout.ts INPUT.json INPUT_FILE_SHA256 CHECKED_AT OUTPUT.json
```

The close-out converter reads pinned references for `founderDecisions`,
`closeout`, `remainingBlocks`, `package` and `evidence`. It verifies the
remaining-blocks file hash against the founder answers and binds each eligible
answer to the corresponding refused baseline row. It writes a new mode-0600
founder file and refuses an existing output path.

A directory departure carries an authority key, the last capture that contained
the member and the first capture in this comparison that lacked the member. Both
source receipts bind the same claim. The older receipt is checked as historical
evidence. Neither the row nor its approval establishes an exact departure date
or a legal end of mandate. A departure and current roster link for the same
authority in one package both refuse, and the departure cannot establish a
current Cabinet or Police identity.

A Police fact with the exact Parliament authority can reuse a passing roster
identity from the same package. The audit names the canonical ID and the roster
claim hash. The office fact still needs its own capture and review. A Cabinet
directory label cannot establish an acting appointment.

The Commission body and the inquiry are distinct. The founding instrument
supports the body's register key and the MM1 inquiry anchor, with separate claims
and reviews. MM2 remains explicitly held for the unresolved location. The
remaining matter proposals are review data until their own authoritative record
supports an anchor. A place, date or participant cannot serve as the missing
court case number. The builder creates no identity, matter or production row.

## Institution heads extension

Migration `20261215180000_m2_institution_heads.sql` follows both M2 and M3. It
keeps the existing publication RPC, request envelope, advisory lock, RLS and
receipt retry semantics. The claim kind is `institution_head`. Its data contains
`bodyKey`, `headTitle`, `personName`, `identity`, `status` (`acting` or `substantive`), nullable
`effectiveDate` and `departureDate`, `verifiedOn` and `reviewUntil`.

The body is a stable connector key. Commission UUIDs have a separate namespace.
An existing head uses the canonical person UUID and a null authority key.
Require a unique matching name or alias. Existing direct reviews remain valid.
An explicit `existing_person` receipt must match that identity.

A new head uses a null canonical ID and an authority key derived by hashing
the canonical array of `m2-institution-head`, body key and normalized person
name. Require a founder `personIdentity` decision of kind `new_person` bound to
the identity, source claim digest, final claim digest, census digest and review
day. Hash the decision as for Commission participants. The publisher derives
the permanent UUID from that key and records the key in the new person's
metadata in the publication transaction. A later claim reuses the UUID.

For exact names, aliases and near-name candidates, include `distinctFrom`
inside that decision. Supply one object with `canonicalId` and a nonblank
`reason` for each matching census person (up to 50). Omit the field when
there are no candidates. The founder must verify the stated distinguishing
facts. An explanation cannot release a reserved UUID, an owned authority
key or an exact collision with another entity type. This exception is confined
to new institution heads.

The common source must have an HTTPS URL on the matching institution
host, a locator identifying the passage, archived digest and capture time less
than 168 hours old. Require an unrevoked `official_record` receipt and an individual
founder decision covering this claim, reviewed on the verification day. A reviewer
checks the name, title, status and dates against the passage. A domain alone
cannot establish those facts.

Start is inclusive and cannot postdate verification. Without a documented start,
use verification as the first supported day. The departure day is exclusive and
must still be future at admission. The review deadline is inclusive in SAST.
Projection intersects these windows for each body. The full claim preserves
`substantive` while the existing office status column uses `in_office`.

The record key hashes the canonical JSON array of kind and body key. One body
has one current exercising head. A change of occupant or status needs an
explicit supersession targeting the old version and binding the replacement
claim. Only this kind permits a different canonical person on supersession.
The old version remains in history. Concurrent substantive and acting claims
for the same body require a further policy decision.

### Capture candidates

These are starting pages for a future authorized capture. Verify the exact
title and named incumbent, follow an allowed leadership link if necessary and
hold the claim without direct evidence. The robots notes reflect local December
7–8 acquisition records (`institutions-dr7JDK` and `institutions-JmNasM`).
Recheck each origin's `/robots.txt` for the actual path and agent. Stop on a
block, challenge or unavailable policy. No live checks were made.

| Key | Required title | Official target | Historical robots observation |
| --- | --- | --- | --- |
| ipid | Executive Director | https://www.ipid.gov.za/ | 200, recheck leadership path |
| siu | Head | https://www.siu.org.za/ | Policy unavailable, hold |
| npa | National Director of Public Prosecutions | https://www.npa.gov.za/npa-leadership | 200, leadership page previously retrieved |
| public-protector | Public Protector | https://www.pprotect.org/ | Policy unavailable, hold |
| agsa | Auditor-General | https://www.agsa.co.za/who-we-are/leadership-and-executive-committee | 404 recorded as absent |
| iec | Chairperson | https://www.elections.org.za/content/About-Us/The-Commission/ | Origin previously blocked, hold and verify path |
| saps | National Commissioner | https://www.saps.gov.za/about/org_structure.php | 404 recorded as absent |

The IEC path is a candidate only. The IPID, SIU and Public Protector roots
are discovery entry points. None of the seven rows is an identity approval.
