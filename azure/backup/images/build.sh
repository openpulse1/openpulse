#!/usr/bin/env bash
# Builds both images with digest-pinned bases and prints the image digests to use as the
# template's backupImage / restoreImage parameters. Usage: bash build.sh <registry/prefix>
# Pushing requires a registry login and is a separately approved step (add --push).
set -euo pipefail
reg=${1:?registry/prefix, e.g. myregistry.azurecr.io/openpulse}; push=${2:-}
here=$(cd "$(dirname "$0")" && pwd)
pin() { docker pull -q "$1" >/dev/null; docker inspect --format '{{index .RepoDigests 0}}' "$1"; }
b_base=$(pin postgres:17-alpine); r_base=$(pin postgres:17-bookworm)
docker build --build-arg BASE="$b_base" -f "$here/backup/Dockerfile" -t "$reg/backup:build" "$here/.."
docker build --build-arg BASE="$r_base" -f "$here/restore/Dockerfile" -t "$reg/restore-test:build" "$here/.."
echo "backup base:  $b_base"; echo "restore base: $r_base"
if [ "$push" = --push ]; then
  for i in backup restore-test; do docker push -q "$reg/$i:build" >/dev/null
    echo "$i image: $(docker inspect --format '{{index .RepoDigests 0}}' "$reg/$i:build")"; done
fi
