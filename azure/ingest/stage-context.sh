#!/usr/bin/env bash
# Copies only what the ingest worker image needs into a fresh build context, so the
# build never sees .env files, node_modules, docs or tests, with or without BuildKit.
#   bash azure/ingest/stage-context.sh <empty-dir>
set -euo pipefail
dest=${1:?destination directory required}
root=$(cd "$(dirname "$0")/../.." && pwd)
[ -d "$dest" ] && [ -z "$(ls -A "$dest")" ] || { echo "destination must be an existing empty directory" >&2; exit 1; }
cd "$root"
git ls-files -z -- package.json package-lock.json tsconfig.json app/api/ingest lib types \
  azure/scheduler/src/lib workers/ingest azure/ingest/Dockerfile \
  | grep -zv -e '\.test\.ts$' -e '/\.env' | xargs -0 cp --parents -t "$dest"
echo "staged $(find "$dest" -type f | wc -l) files"
