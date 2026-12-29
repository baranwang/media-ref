#!/bin/bash
set -euo pipefail
umask 077
keys=$(mktemp -d)
trap 'rm -f "$keys/key" "$keys/hosts"; rmdir "$keys"' EXIT
printf '%s\n' "${AGENT_SSH_KEY:?}" > "$keys/key"
printf '%s\n' "${AGENT_KNOWN_HOSTS:?}" > "$keys/hosts"
unset AGENT_SSH_KEY AGENT_KNOWN_HOSTS
bundle=apps/worker/dist/agent.js
digest=$(sha256sum "$bundle" | cut -d' ' -f1)
read -ra hosts <<< "${AGENT_NODES:?}"
(( ${#hosts[@]} > 0 ))
for host in "${hosts[@]}"; do
  [[ $host =~ ^[a-zA-Z0-9][a-zA-Z0-9.-]*$ ]] || exit 2
  ssh -o BatchMode=yes -o ConnectTimeout=10 -o StrictHostKeyChecking=yes \
    -o UserKnownHostsFile="$keys/hosts" -o IdentitiesOnly=yes \
    -i "$keys/key" "root@$host" "$digest" < "$bundle"
done
