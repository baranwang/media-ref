#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
exec 9>.deploy.lock
flock -w 900 9
[[ ${SSH_ORIGINAL_COMMAND:-} =~ ^[0-9a-f]{64}$ ]] || exit 2

incoming=$(mktemp dist/.incoming.XXXXXX)
trap 'rm -f "$incoming"' EXIT
cat > "$incoming"
echo "$SSH_ORIGINAL_COMMAND  $incoming" | sha256sum -c - >/dev/null
chmod 644 "$incoming"

compose=(docker compose -f compose.yaml)
if [[ -f compose.hk.yaml ]]; then compose+=(-f compose.hk.yaml); fi
if cmp -s "$incoming" dist/agent.js; then
  "${compose[@]}" up -d --no-deps --wait --wait-timeout 90 agent
  echo "Agent already current"
  exit 0
fi

cp dist/agent.js .previous.js
mv "$incoming" dist/agent.js
if ! "${compose[@]}" up -d --no-deps --build --wait --wait-timeout 90 agent; then
  echo "New agent failed, restoring previous bundle" >&2
  mv .previous.js dist/agent.js
  "${compose[@]}" up -d --no-deps --build --wait --wait-timeout 90 agent
  exit 1
fi
echo "Agent ready $SSH_ORIGINAL_COMMAND"
