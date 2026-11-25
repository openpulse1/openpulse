#!/usr/bin/env bash
# Vercel "Ignored Build Step": exit 0 skips the build, any other exit builds.
# Skip only when every change since the last deployed commit is documentation or tests, which
# never reach the site. Vercel throttles function creation when main deploys too often
# (25 Nov 2026: a docs-only push failed with "Creating Vercel Functions ... temporarily throttled").
# Anything uncertain (no previous deployment, commit not in the clone) builds.
set -u
prev=${VERCEL_GIT_PREVIOUS_SHA:-}
[ -n "$prev" ] || exit 1
git cat-file -e "$prev^{commit}" 2>/dev/null || git fetch --quiet --depth=50 origin "$prev" 2>/dev/null || exit 1
git cat-file -e "$prev^{commit}" 2>/dev/null || exit 1
changed=$(git diff --name-only "$prev" HEAD) || exit 1
[ -n "$changed" ] || exit 1
if echo "$changed" | grep -qvE '^(docs/|skills/|__tests__/)|\.md$'; then
  echo "code changed since $prev: building"; exit 1
fi
echo "only documentation or tests changed since $prev: skipping the build"; exit 0
