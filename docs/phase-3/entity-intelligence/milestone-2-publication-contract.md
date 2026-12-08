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
  entries require a passing roster link; gaps and label holds remain in the audit.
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
