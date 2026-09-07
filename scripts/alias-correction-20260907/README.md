# Entity alias correction — 2026-09-07

Removes four entity aliases that collide with ordinary English words and
produced false-positive classifications:

| Entity      | Alias removed |
|-------------|---------------|
| GOOD Party  | `GOOD`        |
| Rise Mzansi | `RISE`        |
| Rise Mzansi | `Gana`        |
| ActionSA    | `James`       |

`ATM`, `PA` and `Moya` are deliberately **not** touched: corpus labelling found
genuine standalone references for each. Scope is fixed at these four.

## Artifacts

| File | Role |
|------|------|
| `../../supabase/migrations/20260907030000_correct_ambiguous_entity_aliases.sql` | The change. No `BEGIN`/`COMMIT` — the caller owns the transaction. |
| `apply_production.sql` | The **only** authorised production path. Opens one transaction, selects the strict contract, includes the migration, records migration history, asserts the result. |
| `rollback_op_a0000000.sql` | Operation-specific rollback. |
| `run_tests.sh` | Assertion harness against a disposable PostgreSQL container. |

## Applying to production

```sh
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 \
  -f /home/lunga/openpulse/scripts/alias-correction-20260907/apply_production.sql
```

Use the **absolute** wrapper path. Two different resolutions are involved and
they must not be confused:

- `psql -f <path>` resolves against the **shell's** working directory. A
  repository-relative `-f` therefore only works from the repository root.
- `\ir` inside the wrapper resolves against the **wrapper file's own**
  directory. That is what makes the split layout work, and what the section H
  cross-directory tests prove.

(The path above is this checkout's location; from a different checkout,
substitute that root.)

## Operational constraint

The migration also lives under `supabase/migrations/`, so a **generic migration
runner reaches it**. Such a runner does not set
`openpulse.alias_correction_mode`, so it selects the default `replay` contract —
which accepts absent and already-corrected targets and skips the production
preconditions.

> Do **not** run `supabase db push`, `supabase db reset`, or any other migration
> runner against production before the authorised `apply_production.sql`
> application above.

After the wrapper runs, it has recorded version `20260907030000` in
`supabase_migrations.schema_migrations` inside the same transaction, and a
runner skips the file. Repository placement introduces the weaker execution
path; it does not authorise using it.

`replay` is retained as the default deliberately: a fresh local database created
by a runner should end up with corrected aliases, and a fail-closed default
would instead break every future `db push` for anyone doing local setup.

## Rollback semantics

`rollback_op_a0000000.sql` requires the complete three-entity operation log and
aborts before touching any row if it is incomplete or unexpected.

- **Restored** — `entities.keywords`, byte-identical to the recorded
  pre-correction arrays.
- **Deleted** — that operation's rows in
  `openpulse_ops.entity_alias_correction`.
- **Retained** — the `schema_migrations` row for `20260907030000`. History is
  deliberately not rewritten: doing so would make recorded state disagree with
  what actually ran, and would let a later `db push` reapply this migration
  unreviewed.
- **Retained** — schema `openpulse_ops` and its now-empty table.

**Consequence:** after a rollback the database holds the original keywords while
history still says the version was applied. **Reapplying therefore requires a
separately reviewed recovery plan** — re-running `apply_production.sql` fails by
design on the retained history row. This is asserted by the harness
(`F1 reapplication BLOCKED by retained history`).

## Validation

```sh
bash scripts/alias-correction-20260907/run_tests.sh    # exit 0 = pass
```

Needs Docker; uses a uniquely named disposable `postgres:17-alpine` container
and removes only that container. No production credentials, no network access to
production.

Negative controls, each of which must exit non-zero:

| Variable | Proves |
|----------|--------|
| `SELFTEST_BREAK=1` | a failed assertion actually fails the run |
| `BREAK_MIGRATION=<name>` | the section D per-file assertion is load-bearing |
| `BREAK_REPO_MISSING=1` | the section D copy guard is load-bearing |
| `REPO=/nonexistent-repo` | repository-sourced inputs are guarded |
| `SEED_SRC=/dev/null` | the seed extraction validator is load-bearing |
| `BREAK_PERTURBATION=1` | every `x()` perturbation is guarded |
| `BREAK_D_SETUP=1` | the section D schema setup is guarded |

## Related repository change

`supabase/seed.sql` drops the bare `'GOOD'` value from the GOOD Party keyword
array (one line). Without it a successful seed run would reintroduce the alias.
