#!/bin/bash
# Local rootful Docker only. Layer a local candidate, not a release, onto
# the known offline runtime seed. Invocation must run under heavy-run.
set -Eeuo pipefail
umask 0077
proof=${1:---ring}
if [[ $# -gt 1 || ( "$proof" != --ring && "$proof" != --legacy ) ]]; then
  printf 'Usage: truenas-ring-rehearse.sh [--ring|--legacy]\n' >&2
  exit 2
fi
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
repo=$(git -C "$here" rev-parse --show-toplevel)
export DOCKER_HOST=unix:///var/run/docker.sock
unset DOCKER_CONTEXT
base=cyberbaser:1dee514
base_id=sha256:5d189a778cd4ecc1bbdd4273a8e6dc977a54185d0c7bbe1b8ce8b9f51660a9e3
candidate=localhost/cyberbaser-truenas:ring-rehearsal
[[ $(docker image inspect --format '{{.Id}}' "$base") == "$base_id" ]]
[[ $(docker info --format '{{json .SecurityOptions}}') != *rootless* ]]
if docker image inspect "$candidate" >/dev/null 2>&1; then
  printf 'The ring rehearsal image tag is already in use.\n' >&2
  exit 1
fi
scratch=$(mktemp -d "$repo/.workspace/cb-ring-appliance.XXXXXXXX")
cleanup() {
  local status=$? failed=0
  trap - EXIT
  if docker image inspect "$candidate" >/dev/null 2>&1; then docker image rm "$candidate" >/dev/null || failed=1; fi
  rm -rf -- "$scratch" || failed=1
  if ((failed)); then printf 'FAIL candidate cleanup\n' >&2; exit 1; fi
  printf 'PASS removed the candidate image and its staging directory\n'
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
mkdir "$scratch/context" "$scratch/dist"
# Keep compiler output separate from the shared worktree's packaging/dist.
bwrap --die-with-parent --ro-bind / / --dev-bind /dev /dev --bind "$scratch" "$scratch" \
  --overlay-src "$repo/packaging" --tmp-overlay "$repo/packaging" --bind "$scratch/dist" "$repo/packaging/dist" \
  --setenv TMPDIR "$scratch" -- bun "$repo/packaging/build.js" --outfile "$scratch/context/cyberbaser"
context=$scratch/context
mkdir "$context/resources"
chmod 0755 "$context/resources" "$context/cyberbaser"
(umask 022; tar --no-same-owner -xf "$scratch/dist/resources.tar" -C "$context/resources")
install -m 0755 "$scratch/dist/render-offline" "$context/render-offline"
install -m 0755 "$here/container-init.sh" "$context/container-init.sh"
jq '.port = 4517 | .reach = "relay-only"' "$here/install.json" > "$context/install.json"
chmod 0644 "$context/install.json"
printf 'FROM %s\nCOPY resources/ /opt/cyberbaser/\nCOPY cyberbaser /opt/cyberbaser/bin/cyberbaser\nCOPY render-offline /opt/cyberbaser/libexec/render-offline\nCOPY container-init.sh /usr/local/bin/cyberbaser-container-init\nCOPY install.json /etc/cyberbaser/install.json\n' "$base" > "$context/Dockerfile"
# The classic builder doesn't reach out for BuildKit metadata. COPY only.
DOCKER_BUILDKIT=0 docker build --pull=false --network=none --memory=1g --memory-swap=1g --cpu-quota=100000 \
  --tag "$candidate" "$context" >/dev/null
image=$(docker image inspect --format '{{.Id}}' "$candidate")
if [[ $proof == --ring ]]; then
  # Check the unmodified baked record, without the fixture's forge override.
  # The administrative command must not substitute image or scratch storage
  # for the dedicated mount.
  if docker container inspect cb-ring-layout-check >/dev/null 2>&1; then
    printf 'The ring layout check container name is in use.\n' >&2
    exit 1
  fi
  if docker run --rm --init --name cb-ring-layout-check --pull never --network none --read-only --cap-drop ALL \
    --security-opt no-new-privileges --user 65533:65530 --memory 64m --memory-swap 64m --cpus 1 --pids-limit 32 \
    --entrypoint /usr/bin/timeout "$image" -s KILL 10 /opt/cyberbaser/bin/cyberbaser publisher ring-site \
    > "$scratch/layout-refusal" 2>&1; then
    printf 'FAIL ring authority without its checkpoint mount\n' >&2
    exit 1
  fi
  grep -Fxq 'Owner administration refused: ENOENT. Check the installed key authority and arguments.' "$scratch/layout-refusal"
  printf 'PASS the baked ring-default record refused a missing checkpoint mount\n'
fi
TMPDIR=$scratch bash "$here/smoke.sh" --truenas "$proof" "$image" relay-only
