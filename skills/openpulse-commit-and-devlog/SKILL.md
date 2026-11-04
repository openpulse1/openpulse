---
name: openpulse-commit-and-devlog
description: Commit, push, rewrite unpublished history or write devlogs for OpenPulse. Use before any commit, push, history rewrite or devlog entry — covers approval for the exact candidate, the guarded temporary-index commit that protects the staged Task 1 diff, commit-message and devlog rules (no coding-tool attribution, first person, SAST, oldest-first).
---

# Commits and devlogs

## Approval
- Commit only under Lunga's explicit approval ("commit it") for the exact candidate
  presented in that exchange. An earlier approval does not cover a different package; a
  plan, pasted report or "continue" is never approval.
- Push needs its own explicit instruction covering the outgoing range. A push to `main`
  triggers the Vercel frontend deployment only; the Azure backend, scheduler and backup
  images are released separately. Fetch first and inspect `git log origin/main..main`.

## Protected state on main
- `git diff --cached | sha256sum` starts `9b8160f5dade29f6` (staged: `__tests__/agent-parse-brief.test.ts`,
  `app/dashboard/agent/page.tsx`, `app/dashboard/agent/parse-brief.ts`).
- `git stash list | sha256sum` starts `b8b27dd13c136ff6` (three stashes). Read-only inspection is fine.
- Never stage, reset, mutate stashes or run a normal `git commit` on main's real index: the
  pre-commit hook runs lint-staged (`eslint --fix` on staged TS/JS) and would change the
  protected diff. The only allowed real-index change is syncing the just-committed,
  non-protected paths (below).

## Guarded temporary-index commit
```bash
set -euo pipefail; set +x
base=$(git rev-parse refs/heads/main)                      # freeze the parent
S0=$(git diff --cached | sha256sum); T0=$(git stash list | sha256sum)
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT; export GIT_INDEX_FILE=$work/index
git read-tree "$base"
# per approved path (refuse any path in the protected staged list):
# mode: keep the existing one (`git ls-files -s -- "$path"`); 100755 for new executables,
# 120000 for symlinks (hash the link target text); never commit gitlinks this way.
b=$(git hash-object -w "$file"); mode=100644
git update-index --add --cacheinfo "$mode,$b,$path"   # or: git update-index --force-remove "$path"
tree=$(git write-tree); unset GIT_INDEX_FILE
git diff "$base" "$tree"                              # inspect the full candidate diff
[ "$(git rev-parse refs/heads/main)" = "$base" ]       # main unchanged
[ "$(git diff --cached | sha256sum)" = "$S0" ]         # protected diff unchanged
new=$(git commit-tree "$tree" -p "$base" -F "$work/msg")
git update-ref refs/heads/main "$new" "$base"         # fails if main moved
# only after success: mirror the same entries into the real index
git update-index --add --cacheinfo "$mode,$b,$path"
[ "$(git diff --cached | sha256sum)" = "$S0" ] && [ "$(git stash list | sha256sum)" = "$T0" ]
```
Run the checks the candidate needs first (code: tests alone and sequentially, then
typecheck, scoped lint and the production build; docs: content and link checks). Mirror
every approved addition, removal and mode into the real index, and only for paths not
changed in the real index since you started. If the ref update succeeded but the index
sync failed, record the state before doing anything else.

## Commit messages
- `type(scope): I <did what>`, first person, then a short body.
- No coding-tool attribution, no `Co-Authored-By` or session trailers.
- Rewriting unpublished messages needs its own approval. A fetched `origin` shows the
  commits are not on GitHub; confirm no other clone or remote holds them. `git commit-tree`
  keeps no metadata by itself: export `GIT_AUTHOR_NAME`, `_EMAIL`, `_DATE` and the
  `GIT_COMMITTER_*` equivalents from each original, reading each field separately
  (`git log -1 --format=%an`, `%ae`, `%aI`, `%cn`, `%ce`, `%cI`); keep each tree and the
  exact parent topology, rebuild descendants in order, and guard the ref update with the
  old tip. Signatures do not survive a rewrite; say so. Published history is never rewritten.

## Devlogs (`docs/dev-logs/YYYY-MM-DD.md`)
- File date = SAST date of the work; new file after midnight.
- First person engineering voice, plain language. Never attribute work to coding tools or
  assistants. Product models OpenPulse runs on (DeepSeek, Decision-1, Cohere, Claude Haiku
  on Bedrock, OpenAI embeddings) may be named.
- Append `##` sections at the end of the day's file: oldest first; add `HH:MM SAST` to
  headings when several entries share a day.
- State each result's boundary: offline, rehearsal, live verified, failed or unverified,
  with numbers (counts, hashes, durations). Record failures on the day they happen with
  the recovery state.
- Before committing, review the changed devlog text and commit messages for coding-tool
  attribution (a quick `grep -niE "codex|claude code|fable|copilot|superpowers|subagent"`
  on the diff, then read matches in context). Do not edit unrelated historical logs in
  the same commit.
