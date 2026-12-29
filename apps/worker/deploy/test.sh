#!/bin/bash
set -euo pipefail
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp"/{deploy,dist,bin,apps/worker/dist}
cp apps/worker/deploy/{receive,rollout}.sh "$tmp/deploy/"
cd "$tmp"
export PATH="$tmp/bin:$PATH"
if ! command -v flock >/dev/null; then
  printf '#!/bin/bash\nexit 0\n' > bin/flock
fi
cat > bin/docker <<'MOCK'
#!/bin/bash
if [[ " $* " == *" --build "* ]]; then
  cat dist/agent.js >> builds
  ! grep -q broken dist/agent.js
fi
MOCK
cat > bin/ssh <<'MOCK'
#!/bin/bash
echo "${@: -2:1}" >> hosts
SSH_ORIGINAL_COMMAND="${!#}" bash deploy/receive.sh
MOCK
chmod +x bin/*
echo old > dist/agent.js
echo good > apps/worker/dist/agent.js
export AGENT_NODES="one two" AGENT_KNOWN_HOSTS=mock AGENT_SSH_KEY=mock
bash deploy/rollout.sh
[[ $(cat builds) == good && $(wc -l < hosts) -eq 2 ]]
echo broken > apps/worker/dist/agent.js
if bash deploy/rollout.sh; then exit 1; fi
[[ $(cat dist/agent.js) == good && $(wc -l < hosts) -eq 3 ]]
if SSH_ORIGINAL_COMMAND=$(printf '%064d' 0) bash deploy/receive.sh < /dev/null; then exit 1; fi
[[ $(cat dist/agent.js) == good && $(wc -l < builds) -eq 3 ]]
