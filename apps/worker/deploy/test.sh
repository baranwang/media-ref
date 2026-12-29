#!/bin/bash
set -euo pipefail
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp"/{deploy,bin}
cp apps/worker/deploy/update.sh "$tmp/deploy/"
cd "$tmp"
export PATH="$tmp/bin:$PATH"
if ! command -v flock >/dev/null; then
  printf '#!/bin/bash\nexit 0\n' > bin/flock
fi
cat > bin/docker <<'MOCK'
#!/bin/bash
set -eu
case "$*" in
  'compose -f compose.yaml ps -q agent') echo "${CONTAINER-running}" ;;
  'compose -f compose.yaml config --images agent') echo ghcr.io/baranwang/media-ref-agent:latest ;;
  'inspect --format {{.Image}} running') cat current ;;
  'pull --quiet ghcr.io/baranwang/media-ref-agent:latest')
    cmp current rollback
    [[ $NEXT != offline ]] ;;
  'image inspect --format {{.Os}}/{{.Architecture}} '*) echo linux/amd64 ;;
  'image inspect --platform linux/amd64 --format {{.Id}} ghcr.io/baranwang/media-ref-agent:latest')
    echo "${NEXT_PLATFORM_ID:-$NEXT}" ;;
  'image inspect --platform linux/amd64 --format {{.Id}} '*) cat current ;;
  'tag '*' media-ref-agent:rollback') echo "$2" > rollback ;;
  'compose -f compose.yaml up -d --no-deps --pull never --wait --wait-timeout 90 agent')
    if [[ ${AGENT_IMAGE:-} == media-ref-agent:rollback ]]; then
      cp rollback current
    else
      echo "$NEXT" > current
    fi
    cat current >> starts
    ! grep -q broken current ;;
  *) echo "Unexpected docker arguments: $*" >&2; exit 2 ;;
esac
MOCK
chmod +x bin/*
unset AGENT_IMAGE
echo old > current
CONTAINER='' NEXT=new bash deploy/update.sh
NEXT=old bash deploy/update.sh
NEXT=rebuilt NEXT_PLATFORM_ID=old bash deploy/update.sh
if NEXT=offline bash deploy/update.sh; then exit 1; fi
[[ ! -f starts ]]
NEXT=good bash deploy/update.sh
if NEXT=broken bash deploy/update.sh; then exit 1; fi
NEXT=broken bash deploy/update.sh
NEXT=republished NEXT_PLATFORM_ID=broken bash deploy/update.sh
[[ $(cat current) == good && $(wc -l < starts) -eq 3 ]]
NEXT=fixed bash deploy/update.sh
[[ $(cat current) == fixed && $(wc -l < starts) -eq 4 ]]
