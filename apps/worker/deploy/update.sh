#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
exec 9>.update.lock
flock -n 9 || exit 0

compose=(docker compose -f compose.yaml)
if [[ -f compose.hk.yaml ]]; then compose+=(-f compose.hk.yaml); fi
container=$("${compose[@]}" ps -q agent)
[[ -n "$container" ]] || exit 0
previous=$(docker inspect --format '{{.Image}}' "$container")
image=$("${compose[@]}" config --images agent)
# A pull can replace the only local tag for the running image.
docker tag "$previous" media-ref-agent:rollback
# Rebuilding the same layers can change the index's provenance attestations.
platform=$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$previous")
current=$(docker image inspect --platform "$platform" --format '{{.Id}}' "$previous")
docker pull --quiet "$image" >/dev/null
next=$(docker image inspect --platform "$platform" --format '{{.Id}}' "$image")
[[ "$current" != "$next" ]] || exit 0
if [[ -f .failed-image && $(<.failed-image) == "$next" ]]; then exit 0; fi

start=("${compose[@]}" up -d --no-deps --pull never --wait --wait-timeout 90 agent)
if ! "${start[@]}"; then
  echo "Agent $next failed startup, restoring $previous" >&2
  AGENT_IMAGE=media-ref-agent:rollback "${start[@]}"
  echo "$next" > .failed-image
  exit 1
fi
echo "Agent ready $next"
