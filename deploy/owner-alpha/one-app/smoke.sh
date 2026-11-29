#!/bin/bash
# Test the image in a disposable offline namespace, either with rootless
# Podman or the Docker TrueNAS recipe. No host listener or engine socket.
set -Eeuo pipefail
umask 0077
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../../.." && pwd)"
engine=podman base_port=4317 owner_ring=false short_gate=false
if [[ ${1:-} == --truenas ]]; then
  shift
  engine=docker base_port=4517
  case ${1:-} in
    --ring) shift; owner_ring=true; short_gate=true ;;
    --legacy) shift; short_gate=true ;;
  esac
  [[ $# -ge 1 && $1 =~ ^sha256:[a-f0-9]{64}$ ]] || { printf 'Pass the immutable local Docker image ID.\n' >&2; exit 2; }
fi
[[ $# -le 2 ]] || { printf 'Usage: smoke.sh [--truenas [--ring|--legacy]] [image] [reach]\n' >&2; exit 2; }
image=$($engine image inspect --format '{{.Id}}' "${1:-localhost/cyberbaser-one-app:lab}")
reach=${2-relay-only}
platform=$($engine image inspect --format '{{.Os}}/{{.Architecture}}' "$image")
printf 'Image %s %s, reach %s, engine %s\n' "$image" "$platform" "$reach" "$engine"
if [[ $engine == podman ]]; then
  [[ $(podman info --format '{{.Host.Security.Rootless}} {{.Host.Security.SELinuxEnabled}}') == 'true true' ]] || {
    printf 'FAIL rootless Podman with SELinux confinement required.\n' >&2; exit 1;
  }
else
  source "$HERE/truenas/lab.sh"
fi
work=$(mktemp -d "${TMPDIR:-/tmp}/cb-oneapp-lab.XXXXXXXX")
pod=${work##*/}
if [[ $engine == docker ]]; then pod=cb-final2; fi
lab_owned=0
volumes=()
pod_created=0
stage=staging
cleanup() {
  local code=$? failed=0 volume
  trap - EXIT
  if [[ $engine == docker ]]; then
    truenas_lab_cleanup || failed=1
  else
    if podman container exists "$pod-node-config-reconcile"; then
      podman rm -f "$pod-node-config-reconcile" >/dev/null 2>&1 || failed=1
    fi
    if ((pod_created)); then podman pod rm -f "$pod" >/dev/null 2>&1 || failed=1; fi
    for volume in "${volumes[@]}"; do podman volume rm "$volume" >/dev/null 2>&1 || failed=1; done
  fi
  rm -rf -- "$work" || failed=1
  if ((failed)); then printf 'FAIL cleanup; inspect only resources named %s\n' "$pod" >&2; exit 1; fi
  printf 'PASS removed lab containers, storage and scratch\n'
  exit "$code"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'printf "FAIL %s (line %s)\n" "$stage" "$LINENO" >&2' ERR
pass() { printf 'PASS %s\n' "$*"; }
wait_for() { local i; for ((i=0;i<80;i++)); do "$@" >/dev/null 2>&1 && return 0; sleep .25; done; return 1; }

node="$pod-node" publisher="$pod-publisher" fixture="$pod-fixture" forge_net="$pod-forge-net"
if [[ $engine == docker ]]; then fixture=cb-final2-forge; forge_net=cb-final2-relay; fi
state=/var/lib/cyberbaser pubstate=/var/lib/cyberbaser-publisher shared=/var/lib/cyberbaser-shared
checkpoint=/var/lib/cyberbaser-publisher-checkpoint
checkpoint_file=$checkpoint/ring-checkpoint.json
node_config_dir=$state/config pub_config_dir=/var/lib/cyberbaser-publisher-config
node_config=$node_config_dir/owner-alpha.json pub_config=$pub_config_dir/owner-alpha.json
sock=/run/cyberbaser-publisher jobs=/opt/cyberbaser/.workspace notes=$shared/notes
mirror=$shared/mirror checkout=$notes/notes
record=/etc/cyberbaser/install.json program=/opt/cyberbaser/bin/cyberbaser
reg=$pubstate/forge/github-app-registration.json token=$pubstate/forge/github-app.json
origin=http://127.0.0.1:$base_port reader=http://127.0.0.1:$((base_port+1))/lab-notes
fake=http://127.0.0.1:48080 enroll=http://127.0.0.1:$((base_port+2))/enroll
repository=lab-owner/lab-notes hosted=/tmp/forge/lab-owner/lab-notes.git
site=$jobs/owner-alpha/site/owner-alpha-site-manifest.json
canaries='gh[ur]_CANARY|cbsCANARY|whsCANARY|FAKEPEMCANARY'
mkdir -m 0755 "$work/fixture"
mkdir -m 0700 "$work/supervisor"
install -m 0644 "$REPO/apps/owner-alpha/test/fake-github.js" "$REPO/packaging/test/container/owner-browser.mjs" "$HERE/test/forge-relay.mjs" "$work/fixture/"
bun build "$HERE/test/publication.mjs" --target=bun --outfile="$work/fixture/publication.mjs" >/dev/null
chmod 0644 "$work/fixture/publication.mjs"
jq --arg fake "$fake" --arg reach "$reach" --argjson port "$base_port" \
  --argjson ring "$owner_ring" '
    . + {github:{origin:$fake},irohRelay:"none",reach:$reach,port:$port}
    | if $ring then select(.ownerRing == true) else del(.ownerRing) end
  ' "$HERE/install.json" > "$work/install.json"
chmod 0644 "$work/install.json"
# Test-only Git transport shim from the native private fixture, applied only
# to the publisher and only to its single synthetic repository's origin.
/usr/bin/cat > "$work/git" <<'SHIM'
#!/bin/bash
set -euo pipefail
args=("$@"); i=0
while ((i < ${#args[@]})); do
  case "${args[i]}" in -C|-c|--git-dir) i=$((i+2));; --no-pager|--no-replace-objects|--*=*) i=$((i+1));; *) break;; esac
done
case "${args[i]:-}" in ls-remote|fetch|push)
  exec /usr/bin/git "${args[@]:0:i}" -c protocol.http.allow=always \
    -c url.http://127.0.0.1:48080/git/lab-owner/lab-notes.git.insteadOf=https://github.com/lab-owner/lab-notes.git "${args[@]:i}" ;;
esac
exec /usr/bin/git "$@"
SHIM
chmod 0755 "$work/git"

dep() { timeout 90 "$engine" exec "$@"; }
base=(--pull never --init --read-only --cap-drop ALL --security-opt no-new-privileges
  --memory 1g --memory-swap 1g --cpus 1 --pids-limit 256
  --tmpfs /tmp:rw,nosuid,nodev,exec,mode=1777,size=256m)
mount_record=(-v "$work/install.json:$record:ro,Z")
vol() {
  if [[ $engine == docker ]]; then printf '%s/data/shared/%s:%s:%s' "$work" "$1" "$2" "${3:-rw}"
  else printf '%s-%s:%s:%s,nocopy' "$pod" "$1" "$2" "${3:-rw}"; fi
}
stage='create disposable storage and isolated network'
if [[ $engine == docker ]]; then
  truenas_lab_init
  fixture_net=(--network none)
  fixture_label=ro
  pass 'all TrueNAS bind sources pre-created with the exact release ownership table'
else
  base+=(--read-only-tmpfs=false --http-proxy=false --log-driver k8s-file)
  podman pod create --name "$pod" --network none --share net >/dev/null
  pod_created=1
  fixture_net=(--pod "$pod")
  fixture_label=ro,Z
  for name in node-state node-config publisher-state publisher-config workspace notes mirror publisher-sockets; do
    podman volume create "$pod-$name" >/dev/null
    volumes+=("$pod-$name")
  done
fi
init_volumes() {
  podman run --rm --pod "$pod" "${base[@]}" --user 0:0 --cap-add CHOWN,DAC_OVERRIDE,FOWNER \
    "${mount_record[@]}" -v "$(vol node-state "$state")" -v "$(vol publisher-state "$pubstate")" \
    -v "$(vol node-config "$node_config_dir")" -v "$(vol publisher-config "$pub_config_dir")" \
    -v "$(vol workspace "$shared/workspace")" -v "$(vol notes "$notes")" -v "$(vol mirror "$mirror")" \
    -v "$(vol publisher-sockets "$sock")" "$image" init-volumes
}
stage='initialize named volumes'
if [[ $engine == podman ]]; then
  init_volumes
  init_volumes >/dev/null
  pass 'volume initialization is repeatable before either service starts'
fi

stage='start fake GitHub with one private note'
relay_mount=()
if [[ $engine == docker ]]; then
  relay_mount=(-v "$work/relay:/lab-relay:rw")
  docker run -d --network cb-final2-bridge --name cb-final2-relay "${base[@]}" --memory 64m --memory-swap 64m --cpus 1 --user 65531:65530 \
    -v "$work/fixture:/fixture:ro" "${relay_mount[@]}" --entrypoint /opt/cyberbaser/libexec/bun "$image" \
    /fixture/forge-relay.mjs to-unix >/dev/null
fi
start_fixture() {
  if [[ $engine == docker ]]; then
    docker run -d --network none --name cb-final2-forge "${base[@]}" --memory 256m --memory-swap 256m --cpus 1 "$@"
  else
    podman run -d "${fixture_net[@]}" --name "$fixture" "${base[@]}" "$@"
  fi
}
start_fixture --user 65531:65530 --workdir /tmp \
  -e HOME=/tmp -e FAKE_GITHUB_PORT=48080 -e "ONE_APP_TEST_PORT=$base_port" -v "$work/fixture:/fixture:$fixture_label" \
  -v "$(vol notes "$notes" ro)" -v "$(vol publisher-sockets "$sock" ro)" "${relay_mount[@]}" --entrypoint /usr/bin/bash "$image" -euc '
  git init -q -b main /tmp/src
  mkdir -p /tmp/src/{Garden,.cyberbaser} /tmp/forge/lab-owner
  printf "allow:\n  - Garden\n" > /tmp/src/publish.yml
  printf "site:\n  baseUrl: lab-owner.github.io/lab-notes\n" > /tmp/src/.cyberbaser/site.yml
  printf "# Lab note\n\nThis is a synthetic public-to-the-fixture note.\n" > /tmp/src/Garden/Note.md
  git -C /tmp/src add .
  git -C /tmp/src -c user.name=Synthetic -c user.email=synthetic@example.invalid commit -qm fixture
  git clone --quiet --bare /tmp/src "$1"
  git -C "$1" remote remove origin
  if [[ -d /lab-relay ]]; then bun /fixture/forge-relay.mjs to-tcp & fi
  exec bun /fixture/fake-github.js /tmp/forge
' bash "$hosted" >/dev/null
curl_flags=(curl -sS --noproxy '*' --max-time 3)
wait_for dep "$fixture" "${curl_flags[@]}" -f "$fake/_control/report"
dep "$fixture" "${curl_flags[@]}" -f -H 'Content-Type: application/json' \
  -d '{"installations":"exact","repository":"lab-owner/lab-notes","anonymousRead":false,"requireInstall":true}' "$fake/_control/scenario" >/dev/null
[[ $(dep "$fixture" "${curl_flags[@]}" -o /dev/null -w '%{http_code}' "$fake/git/$repository.git/info/refs?service=git-upload-pack") == 401 ]]
refs=$(dep "$fixture" git -C "$hosted" show-ref)
commit=$(dep "$fixture" git -C "$hosted" rev-parse HEAD)

host_reconcile() {
  (($#)) || set -- podman restart -t 10 "$publisher"
  bash "$HERE/reconcile-publisher-config.sh" "$work/supervisor" "$image" "$pod-node-config" "$pod-publisher-config" -- "$@" >/dev/null
}
create_publisher() {
  if [[ $engine == docker ]]; then compose up --no-deps -d publisher >/dev/null; return; fi
  podman run -d --pod "$pod" --name "$publisher" "${base[@]}" --user 65533:65530 -e HOME="$pubstate" \
    "${mount_record[@]}" -v "$work/git:/usr/local/bin/git:ro,Z" -v "$(vol publisher-state "$pubstate")" \
    -v "$(vol publisher-config "$pub_config_dir" ro)" -v "$(vol workspace "$jobs")" -v "$(vol notes "$notes" ro)" \
    -v "$(vol mirror "$mirror")" -v "$(vol publisher-sockets "$sock")" "$image" service-publisher >/dev/null
}
create_node() {
  if [[ $engine == docker ]]; then compose up --no-deps -d node >/dev/null; return; fi
  podman run -d --pod "$pod" --name "$node" "${base[@]}" --user 65532:65530 -e HOME="$state/home" -e XDG_CACHE_HOME="$state/cache" \
    "${mount_record[@]}" --mount type=tmpfs,destination=/run/cyberbaser,tmpfs-mode=0700,tmpfs-size=1048576,notmpcopyup,U=true \
    -v "$(vol node-state "$state")" -v "$(vol node-config "$node_config_dir")" -v "$(vol workspace "$jobs")" \
    -v "$(vol notes "$notes")" -v "$(vol mirror "$mirror" ro)" -v "$(vol publisher-sockets "$sock" ro)" "$image" service-node >/dev/null
}
publisher_http_status() {
  local status
  status=$(dep "$publisher" "${curl_flags[@]}" -o /dev/null -w '%{http_code}' "$enroll" 2>/dev/null) || [[ $? == 7 ]] || return 1
  printf '%s' "$status"
}
expect_enrollment_http() {
  local expected=$1
  if $owner_ring; then expected=000; fi
  [[ $(publisher_http_status) == "$expected" ]]
}
ready_publisher() { dep "$publisher" test -S "$sock/publisher.sock.forge" && expect_enrollment_http 200; }
node_cannot_enroll() {
  local status
  if [[ $engine == docker ]]; then
    status=$(dep "$node" "${curl_flags[@]}" -o /dev/null -w '%{http_code}' "$enroll" 2>/dev/null) || [[ $? == 7 ]]
    [[ $status == 000 ]]
  else
    [[ $(dep "$node" "${curl_flags[@]}" -o /dev/null -w '%{http_code}' "$enroll") == 403 ]]
  fi
}
normal_publisher() {
  dep "$publisher" test -S "$sock/publisher.sock" && dep "$publisher" test -S "$sock/publisher.sock.forge" &&
    expect_enrollment_http 410 &&
    "$engine" logs "$publisher" 2>&1 | /usr/bin/grep -Fx 'owner-alpha publisher ready' >/dev/null
}
wait_for_normal_publisher() {
  if ! wait_for normal_publisher; then
    "$engine" logs "$publisher" 2>&1 | /usr/bin/grep -E '^cyberbaser publisher failed(: [a-z0-9-]+)?$' >&2 || :
    return 1
  fi
}
stage='reconcile empty config before starting the real publisher and node'
if [[ $engine == docker ]]; then
  compose up --no-deps -d config-reconciler >/dev/null
else
  host_reconcile
  [[ ! -e "$work/supervisor/applied" ]]
fi
create_publisher
wait_for ready_publisher
create_node
setup_link() { "$engine" logs "$node" 2>&1 | /usr/bin/grep -oE "^Cyberbaser setup: http://127\\.0\\.0\\.1:$base_port/setup/start\\?token=[A-Za-z0-9_-]+$" | cut -d' ' -f3 | tail -n 1; }
wait_for setup_link

stage='verify namespace, accounts, labels, umasks and mounts'
service_status() {
  dep "$1" sh -euc '
    set -- $(/usr/bin/cat /proc/1/task/1/children)
    [[ $# == 1 && $1 =~ ^[0-9]+$ ]]
    exec /usr/bin/cat "/proc/$1/status"
  '
}
for container in "$node" "$publisher" "$fixture"; do
  if [[ $engine == podman ]]; then
    [[ $(podman inspect --format '{{.ProcessLabel}}' "$container") == *:container_t:* ]]
  else
    "$engine" inspect --format '{{json .HostConfig}}' "$container" | jq -e '
      .ReadonlyRootfs and (.Privileged | not) and (.SecurityOpt | all(startswith("no-new-privileges")))
      and .CapDrop == ["ALL"] and .Memory > 0 and .Init' >/dev/null
  fi
  [[ $("$engine" port "$container") == '' ]]
  if [[ $engine == docker && $container == "$publisher" ]]; then
    dep "$container" ip -j link | jq -e 'map(.ifname) | sort == ["eth0","lo"]' >/dev/null
  else
    dep "$container" ip -j link | jq -e 'map(.ifname) == ["lo"]' >/dev/null
  fi
  [[ -z $(dep "$container" ip -4 route show default) && -z $(dep "$container" ip -6 route show default) ]]
  flags=$(service_status "$container")
  /usr/bin/grep -Ex 'CapEff:\s+0{16}' <<<"$flags" >/dev/null
  /usr/bin/grep -Ex 'NoNewPrivs:\s+1' <<<"$flags" >/dev/null
  /usr/bin/grep -Ex 'Seccomp:\s+2' <<<"$flags" >/dev/null
  dep "$container" findmnt -n -o OPTIONS -T / | /usr/bin/grep -Eq '^ro(,|$)'
done
if [[ $engine == docker ]]; then
  [[ $(dep "$node" readlink /proc/1/ns/net) != "$(dep "$publisher" readlink /proc/1/ns/net)" ]]
  [[ $(dep "$publisher" readlink /proc/1/ns/net) == "$(dep "$forge_net" readlink /proc/1/ns/net)" ]]
  [[ $(dep "$node" readlink /proc/1/ns/net) == "$(dep "$fixture" readlink /proc/1/ns/net)" ]]
  [[ -z $(dep "$forge_net" ip -4 route show default) && -z $(dep "$forge_net" ip -6 route show default) ]]
else
  [[ $(dep "$node" readlink /proc/1/ns/net) == "$(dep "$publisher" readlink /proc/1/ns/net)" ]]
fi
[[ $(dep "$node" readlink /proc/1/ns/pid) != "$(dep "$publisher" readlink /proc/1/ns/pid)" ]]
[[ $(dep "$node" id -u):$(dep "$node" id -g) == 65532:65530 ]]
[[ $(dep "$publisher" id -u):$(dep "$publisher" id -g) == 65533:65530 ]]
[[ $(dep "$fixture" id -u) == 65531 ]]
service_status "$node" | /usr/bin/grep -Ex 'Umask:\s+0007' >/dev/null
service_status "$publisher" | /usr/bin/grep -Ex 'Umask:\s+0027' >/dev/null
[[ $(dep "$node" sha256sum "$record") == "$(dep "$publisher" sha256sum "$record")" ]]
mounts() { "$engine" inspect --format '{{json .Mounts}}' "$1" | jq -c 'map([.Destination,.Type,.RW]) | sort'; }
expected_mounts() { jq -nc '$ARGS.positional | map(split(":") | [.[0],.[1],(.[2] == "rw")]) | sort' --args "$@"; }
assert_mounts() {
  local type=volume
  local -a checkpoint_mount=()
  if [[ $engine == docker ]]; then type=bind; checkpoint_mount+=("$checkpoint:bind:rw"); fi
  [[ $(mounts "$node") == "$(expected_mounts "$state:$type:rw" "$node_config_dir:$type:rw" "$jobs:$type:rw" "$notes:$type:rw" "$mirror:$type:ro" "$sock:$type:ro" "$record:bind:ro")" ]]
  [[ $(mounts "$publisher") == "$(expected_mounts "$pubstate:$type:rw" "${checkpoint_mount[@]}" "$pub_config_dir:$type:ro" "$jobs:$type:rw" "$notes:$type:ro" "$mirror:$type:rw" "$sock:$type:rw" "$record:bind:ro" '/usr/local/bin/git:bind:ro')" ]]
  local -a extras=()
  if [[ $engine == docker ]]; then extras+=('/lab-relay:bind:rw'); fi
  [[ $(mounts "$fixture") == "$(expected_mounts '/fixture:bind:ro' "$notes:$type:ro" "$sock:$type:ro" "${extras[@]}")" ]]
  if [[ $engine == docker ]]; then
    local reconciler=$(compose ps -q config-reconciler)
    [[ $(mounts "$reconciler") == "$(expected_mounts "$node_config_dir:bind:ro" "$pub_config_dir:bind:rw")" ]]
    [[ $(docker inspect --format '{{.HostConfig.NetworkMode}}' "$reconciler") == none ]]
  fi
}
assert_mounts
metadata() { [[ $(dep "$1" stat -c '%u:%g:%a' "$2") == "$3" ]]; }
layout_path=$state/layout.json
if [[ $engine == docker ]]; then layout_path=/run/cyberbaser/layout.json; fi
metadata "$node" "$state" 65532:65530:700
metadata "$node" "$state/renderers" 65532:65530:700
metadata "$node" /run/cyberbaser 65532:65530:700
metadata "$node" "$jobs/owner-alpha/store/jobs" 65532:65530:770
metadata "$publisher" "$pubstate" 65533:65530:700
if [[ $engine == docker ]]; then
  metadata "$publisher" "$checkpoint" 65533:65530:700
  dep "$node" test ! -e "$checkpoint"
fi
metadata "$node" "$mirror" 65533:65530:750
metadata "$publisher" "$notes" 65532:65530:770
metadata "$publisher" "$sock" 65533:65530:710
metadata "$node" "$sock/publisher.sock.forge" 65533:65530:660
metadata "$node" "$sock/publisher.sock.owners" 65533:65530:660
dep "$node" test ! -S "$sock/publisher.sock"  # not the normal publishing service yet
pass 'confined services, no published ports or GitHub egress; exact network, mount and account separation'

stage='verify setup-mode sockets and distinct enrollment identities'
owner_status() {
  dep "$node" bun -e '
    import {createConnection} from "node:net";
    const socket = createConnection(process.argv[1], () => socket.write("{\"v\":1,\"op\":\"status\"}\n"));
    socket.setTimeout(2000, () => socket.destroy(new Error("owner status timeout")));
    socket.pipe(process.stdout);
  ' "$sock/publisher.sock.owners" | jq -ce 'select(.ok) | .result'
}
status=$(owner_status)
node_cannot_enroll
expect_enrollment_http 200
viewer() { timeout 60 "$engine" exec "$fixture" bun /fixture/publication.mjs "$@"; }
signing_state=("$pubstate/owners/publisher-key.json")
if $owner_ring; then
  source "$HERE/truenas/ring-lab.sh"
  pin_ring
  status=$(owner_status)
  signing_state+=("$checkpoint_file" "$pubstate/owners/ring-history.json")
else
  jq -e '.devices == 0 and .enrollmentOpen' <<< "$status" >/dev/null
  signing_state+=("$pubstate/owners/enrollment.json")
  if [[ $engine == docker ]]; then
    [[ $(dep "$forge_net" "${curl_flags[@]}" -o /dev/null -w '%{http_code}' "$enroll") == 403 ]]
  else
    [[ $(dep "$fixture" "${curl_flags[@]}" -o /dev/null -w '%{http_code}' "$enroll") == 403 ]]
  fi
  pass 'publisher loopback denied the unlisted fixture UID; the node could not read the enrollment page'
fi
viewer_status() {
  if $owner_ring; then ring_status; else viewer status | jq -e '.ok' >/dev/null; fi
}


blockers=0
ipv4=$(dep "$node" "$program" validate-reach "$reach")
declare -A setup_udp=()
check_listeners() {
  local phase=$1 active=${2:-yes} rows socket_addr users ipv6='[::1]' family count expected pid
  pid=$(service_status "$node" | /usr/bin/grep -E '^Pid:' | tr -cd '0-9')
  [[ $pid =~ ^[1-9][0-9]*$ ]]
  rows=$(dep "$node" ss -H -lnt)
  while read -r _ _ _ socket_addr _; do
    [[ -n "$socket_addr" ]] || continue
    case "$socket_addr" in
      "127.0.0.1:$base_port"|"127.0.0.1:$((base_port+1))"|127.0.0.1:48080) ;;
      "127.0.0.1:$((base_port+2))") [[ $engine != docker ]] || return 1 ;;
      *) printf 'FAIL %s: unexpected TCP listener %s\n' "$phase" "$socket_addr" >&2; return 1 ;;
    esac
  done <<< "$rows"
  # Count exactly the carrier's UDP sockets, including IPv6, and verify their
  # owner PID. Never use direct mode as a blanket exception for wildcard UDP.
  for family in 4 6; do
    rows=$(dep "$node" ss -H "-$family" -lnup)
    if [[ "$active" == no ]]; then [[ -z "$rows" ]] || return 1; continue; fi
    expected=$ipv4
    [[ "$family" != 6 ]] || expected=$ipv6
    [[ "$reach" != direct ]] || { expected=0.0.0.0; [[ "$family" != 6 ]] || expected='[::]'; }
    count=0
    while read -r _ _ _ socket_addr _ users; do
      [[ -n "$socket_addr" ]] || continue
      if [[ "$users" != *"pid=$pid,"* ]]; then
        printf 'FAIL %s: UDP IPv%s listener %s does not belong to the node\n' "$phase" "$family" "$socket_addr" >&2; return 1
      fi
      if [[ "${socket_addr%:*}" != "$expected" && ! ( "$reach" == direct && "${socket_addr%:*}" == '*' ) ]]; then
        printf 'FAIL %s: UDP IPv%s listener %s not on %s\n' "$phase" "$family" "$socket_addr" "$expected" >&2; return 1
      fi
      # The native endpoint can retain its exact closed setup sockets until
      # the in-process handoff's handles are collected. Check their addresses
      # above too, but require one new socket per family from the normal node.
      if [[ "$phase" == runtime && "$socket_addr" == "${setup_udp[$family]}" ]]; then continue; fi
      if [[ "$phase" == agent ]]; then setup_udp[$family]=$socket_addr; fi
      if [[ $engine == docker ]]; then printf 'BIND %s UDP IPv%s %s\n' "$phase" "$family" "$socket_addr"; fi
      count=$((count+1))
    done <<< "$rows"
    if [[ "$count" != 1 ]]; then
      printf 'FAIL %s: expected one UDP IPv%s socket, got %s\n' "$phase" "$family" "$count" >&2; return 1
    fi
  done
  pass "$phase ($reach): all TCP loopback; $([[ "$active" == yes ]] && printf 'exact node UDP binds' || printf 'no UDP yet')"
}
stage='check initial setup listeners'
[[ $(dep "$node" jq -r '.reach' "$layout_path") == "$reach" ]]
check_listeners welcome no
if [[ $engine == docker ]]; then
  [[ $(docker network inspect --format '{{.Internal}}' cb-final2-bridge) == true ]]
  for role in cb-final2-node cb-final2-publisher cb-final2-reconciler; do
    [[ $(docker inspect --format '{{.HostConfig.RestartPolicy.Name}}' "$role") == unless-stopped ]]
  done
  abi=$(dep "$node" /opt/cyberbaser/libexec/render-offline --landlock-abi)
  [[ $abi =~ ^[0-9]+$ && $abi -ge 6 ]]
  printf 'PASS default Docker profile reports Landlock ABI %s\n' "$abi"
  memory_peak welcome "$node" "$publisher" cb-final2-reconciler "$fixture" "$forge_net"
fi

stage='exercise manifest bootstrap and mirror copy'
if ! setup_link | timeout 90 "$engine" exec -i "$fixture" bash -euc 'read -r link; bun /fixture/owner-browser.mjs setup-private "$link" "$1" /tmp/owner.cookie' bash "$repository" > "$work/browser" 2>&1; then
  jq -r 'select(.ok == false) | .stage | select(test("^[a-z-]+$"))' "$work/browser" 2>/dev/null || :
  false
fi
jq -e '.ok and .count == 1 and .publishYmlKept and .privateOffered and .manifest == {formAllowed:true,replayRefused:true,githubClicks:3}' "$work/browser" >/dev/null
[[ $(dep "$node" git -C "$checkout" rev-parse HEAD) == "$commit" ]]
[[ $(dep "$node" git -C "$mirror/notes.git" rev-parse refs/heads/main) == "$commit" ]]
[[ -z $(dep "$node" git -C "$mirror/notes.git" remote) ]]
if dep "$node" touch "$mirror/notes.git/.write-probe" 2>/dev/null; then false; fi
if dep "$publisher" touch "$checkout/.write-probe" 2>/dev/null; then false; fi
metadata "$publisher" "$reg" 65533:65530:600
metadata "$publisher" "$token" 65533:65530:600
dep "$publisher" /usr/bin/grep -Eq '"createdBy":"manifest".*cbsCANARY|cbsCANARY.*"createdBy":"manifest"' "$reg"
dep "$publisher" /usr/bin/grep -Eq 'ghu_CANARY' "$token"
dep "$publisher" /usr/bin/grep -Eq 'ghr_CANARY' "$token"
pass 'manifest Create/Install/Authorize and replay refusal; private site chosen; exact checkout and read-only credential-free mirror'

stage='open the phone page without pairing'
dep "$fixture" bun /fixture/owner-browser.mjs phone-page /tmp/owner.cookie | jq -e --argjson ring "$owner_ring" '
  .ok and (.frameAllowed | not) and (.enrolFrame | not) and (.paired | not) and .ringGuidance == $ring' >/dev/null
check_listeners phone
node_key=$(dep "$node" sha256sum "$state/iroh/iroh-node.json")

stage='verify persistence across a service restart'
before=$(dep "$publisher" sha256sum "$reg" "$token" "${signing_state[@]}")
"$engine" stop -t 10 "$node" "$publisher" >/dev/null
[[ $("$engine" inspect --format '{{.State.ExitCode}}' "$node") != 137 ]]
[[ $("$engine" inspect --format '{{.State.ExitCode}}' "$publisher") == 0 ]]
"$engine" start "$publisher" >/dev/null
wait_for ready_publisher
old_link=$(setup_link)
"$engine" start "$node" >/dev/null
fresh_link() { local link; link=$(setup_link) && [[ "$link" != "$old_link" ]]; }
wait_for fresh_link
[[ $(owner_status) == "$status" ]]
[[ $(dep "$publisher" sha256sum "$reg" "$token" "${signing_state[@]}") == "$before" ]]
# The pre-restart cookie is not a persisted authority. A fresh setup link
# opens the saved phone step without registering or authorizing another App.
[[ $(dep "$fixture" bash -euc 'curl -sS --max-time 3 -H "Cookie: $(/usr/bin/cat /tmp/owner.cookie)" -o /dev/null -w "%{http_code}" "$1/setup"' bash "$origin") == 403 ]]
setup_link | "$engine" exec -i "$fixture" bash -euc '
  umask 0077
  read -r link
  curl -fsS --max-time 3 "$link" | /usr/bin/grep -F ">Start setup</button>" >/dev/null
  code=$(printf "token=%s" "${link##*token=}" | curl -fsS --max-time 3 -H "Origin: $1" \
    -H "Content-Type: application/x-www-form-urlencoded" --data-binary @- -c /tmp/new.jar \
    -o /dev/null -w "%{http_code}" "$1/setup/start")
  [[ "$code" == 303 ]]
  curl -fsS --max-time 3 -b /tmp/new.jar "$1/setup" | /usr/bin/grep -F "data-step=\"phone\"" >/dev/null
  /usr/bin/grep -E "^#HttpOnly_" /tmp/new.jar | cut -f6,7 | tr "\t" "=" > /tmp/new.cookie
' bash "$origin"
[[ $(dep "$node" sha256sum "$state/iroh/iroh-node.json") == "$node_key" ]]
check_listeners restarted-phone
[[ $(dep "$node" git -C "$checkout" rev-parse HEAD) == "$commit" ]]
[[ $(dep "$fixture" git -C "$hosted" show-ref) == "$refs" ]]
dep "$fixture" "${curl_flags[@]}" -f "$fake/_control/report" | jq -e '
  .manifest | .created == 1 and .converted == 1 and .installs == 1 and .authorizations == 1 and .webExchanges == 1
' >/dev/null
dep "$fixture" "${curl_flags[@]}" -f "$fake/_control/report" | jq -e '.pushes == [] and (.denied | all(.receive == false)) and (.fetches | length > 0)' >/dev/null
pass 'both roles restarted; preserved phone step, exact checkout, owner authority and forge credentials; no push'

if ! $owner_ring; then
  stage='enroll one signing device through the independent admin handoff'
  dep "$publisher" "$program" publisher enroll-code | /usr/bin/grep -oE '^[[:space:]]+Code: [A-Z0-9-]+' | \
    cut -d ' ' -f 4 | timeout 60 "$engine" exec -i "$fixture" bun /fixture/publication.mjs enroll | jq -e '.ok' >/dev/null
  metadata "$fixture" /tmp/one-app-device.json 65531:65530:600
  pass 'the separate viewer enrolled through publisher admin stdout only; the fixture seed stayed on that device'
fi
viewer_status
publisher_key=$(dep "$publisher" sha256sum "$pubstate/owners/publisher-key.json")

stage='finish setup and reconcile the config event'
browser() { dep "$fixture" bun /fixture/owner-browser.mjs "$@" /tmp/new.cookie; }
browser step skip | jq -e '.ok and .step == "agent"' >/dev/null
check_listeners agent
browser step skip | jq -e '.ok and .step == "done"' >/dev/null
if $short_gate; then
  # The current setup hands off after drawing the ready page. Use a fresh
  # HTTP connection on each side of the handoff, not the old Bun fetch pool.
  dep "$fixture" bash -euc 'curl -fsS --max-time 3 -H "Cookie: $(< /tmp/new.cookie)" "$1/setup"' bash "$origin" \
    | /usr/bin/grep -F 'data-step="done"' >/dev/null
fi
# The harness is the host supervisor here: recognize the first completed
# atomic write, then invoke the same oneshot a host path unit would call.
wait_for dep "$node" test -f "$node_config"
if [[ $engine == podman ]]; then host_reconcile; fi
wait_for_normal_publisher
metadata "$node" "$node_config" 65532:65530:600
metadata "$publisher" "$pub_config" 65533:65530:600
node_config_hash() { dep "$node" sha256sum "$node_config" | cut -d' ' -f1; }
pub_config_hash() { dep "$publisher" sha256sum "$pub_config" | cut -d' ' -f1; }
[[ $(pub_config_hash) == "$(node_config_hash)" ]]
if [[ $engine == podman ]]; then [[ $(<"$work/supervisor/applied") == "$(pub_config_hash)" ]]; fi
node_cannot_enroll
viewer_status
pass 'atomic config handoff activated the normal publisher with its installed owner authority retained'

stage='reject bad input and ignore repeated config events'
started_at() { "$engine" inspect --format '{{.State.StartedAt}}' "$publisher"; }
active_start=$(started_at)
active_hash=$(pub_config_hash)
if [[ $engine == podman ]]; then host_reconcile; fi
[[ $(started_at) == "$active_start" ]]
dep "$node" bash -euc 'mv -- "$1" "$1.lab-good"; umask 0077; printf "{}\n" > "$1.lab-bad"; mv -- "$1.lab-bad" "$1"' bash "$node_config"
if [[ $engine == docker ]]; then
  refused_config() { compose logs --no-log-prefix config-reconciler 2>&1 | /usr/bin/grep -Fx 'Container publisher config was not reconciled.'; }
  wait_for refused_config
elif host_reconcile; then false; fi
[[ $(started_at) == "$active_start" && $(pub_config_hash) == "$active_hash" ]]
dep "$node" rm -- "$node_config"
if [[ $engine == docker ]]; then sleep 3; elif host_reconcile; then false; fi
[[ $(started_at) == "$active_start" && $(pub_config_hash) == "$active_hash" ]]
dep "$node" mv -- "$node_config.lab-good" "$node_config"
if [[ $engine == docker ]]; then sleep 3; else host_reconcile; fi
[[ $(started_at) == "$active_start" && $(pub_config_hash) == "$active_hash" ]]
pass 'invalid and missing config did not activate or downgrade; repeat events did not restart the publisher'

stage='verify normal node listeners and the pinned stock private site'
runtime_ready() { dep "$node" test -S /run/cyberbaser/review.sock \
  && dep "$fixture" "${curl_flags[@]}" -o /dev/null "$origin/owner/review"; }
wait_for_runtime() {
  if ! wait_for runtime_ready; then
    "$engine" logs "$node" 2>&1 | /usr/bin/grep -E '^(Cyberbaser could not start after setup|Owner alpha startup failed): [a-z0-9-]+$' >&2 || :
    return 1
  fi
}
wait_for_runtime
if $short_gate; then
  handoff_ready() {
    [[ $(dep "$fixture" bash -euc 'curl -sS --max-time 3 -o /dev/null -w "%{http_code}" -H "Cookie: $(< /tmp/new.cookie)" "$1/owner/review"' bash "$origin") == 200 ]]
  }
  wait_for handoff_ready
else
  browser landed | jq -e '.ok' >/dev/null
fi
dep "$node" jq -e --arg reach "$reach" '.iroh.reach == $reach and .iroh.relay == "none"' "$node_config" >/dev/null
check_listeners runtime
quartz_pin=4923affa7722dfc751f1074348e6dad214fe0c08
site_at() {
  dep "$node" jq -e --arg head "$1" --arg build "$2" --arg pin "$quartz_pin" \
    '.source.head == $head and .renderer.name == $build and .renderer.revision == $pin and .site.htmlPages > 0' "$site" >/dev/null
}
reader_note() {
  dep "$fixture" bash -euc 'curl -fsS --max-time 3 -H "Cookie: $(< /tmp/new.cookie)" "$1"' bash "$reader/Garden/Note" \
    | /usr/bin/grep -F "$1" >/dev/null
}
reader_refusals() {
  [[ $(dep "$fixture" "${curl_flags[@]}" -o /dev/null -w '%{http_code}' "$reader/Garden/Note") == 403 ]]
  [[ $(dep "$fixture" "${curl_flags[@]}" -H "Cookie: owner_alpha_session=$(printf '%043d' 0)" \
    -o /dev/null -w '%{http_code}' "$reader/Garden/Note") == 403 ]]
}
reader_refusals
wait_for_site() {
  local i
  for ((i=0;i<180;i++)); do site_at "$1" "$2" 2>/dev/null && reader_note "$3" 2>/dev/null && return 0; sleep .5; done
  # Report only a known startup failure identifier; raw logs can hold codes.
  "$engine" logs "$node" 2>&1 | /usr/bin/grep -E '^(Owner site not ready|Owner alpha startup failed|Cyberbaser could not start after setup): [a-z0-9-]+$' >&2 || :
  return 1
}
prior_note='This is a synthetic public-to-the-fixture note.'
signed_note='This is the signed synthetic update.'
wait_for_site "$commit" quartz-cyberbase "$prior_note"
[[ $(dep "$node" sha256sum "$state/iroh/iroh-node.json") == "$node_key" ]]
pass 'stock Quartz served its offline build with the owner cookie; absent and bad cookies were refused'
if [[ $engine == docker ]]; then memory_peak quartz "$node" "$publisher" cb-final2-reconciler "$fixture" "$forge_net"; fi

stage='check unsigned publication refusal from the normal publisher'
node_helper() {
  # "$engine" exec does not inherit the running service's umask. Use the node's
  # real 0007 so the publisher can write its receipt in the shared job store.
  timeout 90 "$engine" exec -i "$node" bash -euc 'umask 0007; exec bun - "$@"' bash "$@" < "$work/fixture/publication.mjs"
}
job=OA-one-app-signed
node_helper unsigned "$job" > "$work/job" || { jq -r '.code // empty' "$work/job" >&2; false; }
next_commit=$(jq -er 'select(.state == "awaiting-approval" and .reason == "owner-approval-missing") | .commit | select(test("^[a-f0-9]{40}$"))' "$work/job")
[[ "$next_commit" != "$commit" && $(dep "$fixture" git -C "$hosted" show-ref) == "$refs" ]]
dep "$fixture" "${curl_flags[@]}" -f "$fake/_control/report" | jq -e '.pushes == [] and (.denied | all(.receive == false))' >/dev/null
pass 'the publisher rejected the unsigned job before any fake-forge push or ref update'

no_canary() { local code; if "$@" >/dev/null; then return 1; else code=$?; [[ $code == 1 ]]; fi; }
check_log() {
  "$engine" logs "$1" > "$work/log" 2>&1
  no_canary /usr/bin/grep -aEq "$canaries" "$work/log"
}
recreate_services() {
  local first_node first_publisher
  first_node=$("$engine" inspect --format '{{.Id}}' "$node")
  first_publisher=$("$engine" inspect --format '{{.Id}}' "$publisher")
  "$engine" stop -t 10 "$node" "$publisher" >/dev/null
  [[ $("$engine" inspect --format '{{.State.ExitCode}}' "$node") == 0 ]]
  [[ $("$engine" inspect --format '{{.State.ExitCode}}' "$publisher") == 0 ]]
  check_log "$node"
  check_log "$publisher"
  "$engine" rm "$node" "$publisher" >/dev/null
  create_publisher
  wait_for_normal_publisher
  create_node
  wait_for_runtime
  # The old cookie must not survive recreation. Redeem a new link without
  # printing the synthetic link or storing it in process arguments.
  [[ $(dep "$fixture" bash -euc 'curl -sS --max-time 3 -H "Cookie: $(< /tmp/new.cookie)" -o /dev/null -w "%{http_code}" "$1"' bash "$reader/Garden/Note") == 403 ]]
  "$engine" logs "$node" 2>&1 | /usr/bin/grep -oE "^Owner alpha bootstrap: http://127\.0\.0\.1:$base_port/owner/bootstrap\?token=[A-Za-z0-9_-]+$" | cut -d' ' -f4 | \
    "$engine" exec -i "$fixture" bash -euc '
      umask 0077
      read -r link
      [[ $(curl -fsS --max-time 3 -c /tmp/reader.jar -o /dev/null -w "%{http_code}" "$link") == 303 ]]
      /usr/bin/grep -E "^#HttpOnly_" /tmp/reader.jar | cut -f6,7 | tr "\t" "=" > /tmp/new.cookie
    '
  [[ $("$engine" inspect --format '{{.Id}}' "$node") != "$first_node" ]]
  [[ $("$engine" inspect --format '{{.Id}}' "$publisher") != "$first_publisher" ]]
  assert_mounts
  viewer_status
  [[ $(dep "$publisher" sha256sum "$pubstate/owners/publisher-key.json") == "$publisher_key" ]]
  [[ $(dep "$node" sha256sum "$state/iroh/iroh-node.json") == "$node_key" ]]
}

stage='recreate the node and publisher while the job waits for approval'
job_state=$jobs/owner-alpha/store/jobs/$job/state.json
pending_job_hash=$(dep "$node" sha256sum "$job_state")
pending_site_hash=$(dep "$node" sha256sum "$site")
recreate_services
check_listeners pending-runtime
if [[ $engine == docker ]]; then memory_peak pending "$node" "$publisher"; fi
[[ $(dep "$node" sha256sum "$job_state") == "$pending_job_hash" ]]
dep "$node" jq -e '.state == "awaiting-approval"' "$job_state" >/dev/null
[[ $(dep "$node" git -C "$checkout" rev-parse HEAD) == "$next_commit" ]]
[[ $(dep "$node" git -C "$mirror/notes.git" rev-parse refs/heads/main) == "$commit" ]]
[[ $(dep "$fixture" git -C "$hosted" show-ref) == "$refs" ]]
[[ $(dep "$node" sha256sum "$site") == "$pending_site_hash" ]]
wait_for_site "$commit" quartz-cyberbase "$prior_note"
if reader_note "$signed_note"; then false; fi
dep "$fixture" "${curl_flags[@]}" -f "$fake/_control/report" | jq -e '.pushes == [] and (.denied | all(.receive == false))' >/dev/null
pass 'unsigned job and exact local commit survived recreation; the reader stayed on the published revision and no push occurred'

stage='sign and publish the exact commit from the fixture viewer'
sign_publish() {
  local target=$1; shift
  timeout 30 "$engine" exec "$fixture" env GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=safe.directory GIT_CONFIG_VALUE_0="$checkout" \
    bun /fixture/publication.mjs "$@" "$target" "$checkout" "https://github.com/$repository.git" main
}
if $owner_ring; then
  test_ring_rollback
  stage='sign and publish the exact commit from the fixture viewer'
  sign_publish "$next_commit" ring-sign first > "$work/approval"
else
  sign_publish "$next_commit" sign > "$work/approval"
fi
# Pass one approved record, not the fixture device seed, across the boundary.
timeout 30 "$engine" exec -i "$node" bash -euc 'umask 0077; /usr/bin/cat > /tmp/lab-approval' < "$work/approval"
if ! node_helper submit-signed "$job" > "$work/push"; then
  jq -r '.code // empty' "$work/push" >&2
  dep "$fixture" "${curl_flags[@]}" -f "$fake/_control/report" | jq '{pushes: (.pushes | length), deniedReceive: ([.denied[] | select(.receive)] | length)}' >&2
  false
fi
jq -e '.ok' "$work/push" >/dev/null
dep "$node" rm -- /tmp/lab-approval
[[ $(dep "$fixture" git -C "$hosted" show-ref) == "$next_commit refs/heads/main" ]]

stage='recover the completed push after node and publisher container recreation'
recreate_services
check_listeners restarted-runtime
wait_for_site "$next_commit" quartz-cyberbase "$signed_note"
[[ $(dep "$fixture" git -C "$hosted" show-ref) == "$next_commit refs/heads/main" ]]
[[ $(dep "$fixture" git -C "$hosted" rev-parse HEAD^) == "$commit" ]]
[[ $(dep "$fixture" git -C "$hosted" diff --name-only "$commit" "$next_commit") == Garden/Note.md ]]
[[ $(dep "$node" git -C "$mirror/notes.git" rev-parse refs/heads/main) == "$next_commit" ]]
# Smart HTTP may first return a 401 auth challenge for an anonymous request.
# Only the signed job may reach Git receive-pack; its authenticated retry works.
dep "$fixture" "${curl_flags[@]}" -f "$fake/_control/report" | jq -e '
  (.pushes | length) == 1 and .pushes[0].kind == "app" and .pushes[0].current
  and (.denied | all(.receive == false or .hadAuthorization == false))
' >/dev/null
pass 'one valid signed job pushed one exact commit, and the stock reader rebuilt from it across recreation'
if [[ $engine == docker ]]; then memory_peak signed-stock "$node" "$publisher"; fi

if $short_gate; then exit 0; fi

stage='select the synthetic custom renderer and rebuild privately'
# Fixture provisioning only: no product update/rollback procedure is implied.
renderer="$state/renderers/one-app-fixture"
"$engine" exec -i "$node" bash -euc 'umask 0077; mkdir -m 0700 -- "$1"; /usr/bin/cat > "$1/build"; chmod 0700 "$1/build"' \
  bash "$renderer" < "$HERE/test/custom-renderer.sh"
metadata "$node" "$renderer" 65532:65530:700
metadata "$node" "$renderer/build" 65532:65530:700
dep "$node" "${curl_flags[@]}" -f "$fake/_control/report" >/dev/null
active_start=$(started_at)
if [[ $engine == docker ]]; then active_restart=$(docker inspect --format '{{.RestartCount}}' "$publisher"); fi
"$engine" exec "$node" bash -euc '
  umask 0077
  jq --arg dir "$2" --arg pin "$3" ".renderer = {name:\"one-app-fixture\",directory:\$dir,quartzCommit:\$pin,fingerprint:[\"build\"]}" "$1" > "$1.lab-next"
  mv -- "$1.lab-next" "$1"
' bash "$node_config" "$renderer" "$quartz_pin"
if [[ $engine == docker ]]; then
  changed_publisher() { [[ $(pub_config_hash) == "$(node_config_hash)" && $(started_at) != "$active_start" ]]; }
  wait_for changed_publisher
  wait_for_normal_publisher
  active_start=$(started_at)
  active_count=$(docker inspect --format '{{.RestartCount}}' "$publisher")
  [[ $active_count == "$((active_restart + 1))" ]]
  sleep 3
  [[ $(started_at) == "$active_start" ]]
  [[ $(docker inspect --format '{{.RestartCount}}' "$publisher") == "$active_count" ]]
  pass 'one automatic publisher restart applied a new valid config; repeated polls did not cause a loop'
else
  active_start=$(started_at)
  if host_reconcile false; then false; fi
  [[ ! -e "$work/supervisor/applied" && $(started_at) == "$active_start" && $(pub_config_hash) == "$(node_config_hash)" ]]
  host_reconcile
  wait_for_normal_publisher
  [[ $(started_at) != "$active_start" && $(<"$work/supervisor/applied") == "$(pub_config_hash)" ]]
  pass 'a failed restart was not acknowledged; retry activated the already-copied config'
fi
recreate_services
wait_for_site "$next_commit" one-app-fixture "$signed_note"
reader_note 'data-renderer="one-app-fixture"'
pass 'custom renderer built through the configured slot and could not reach the fake forge'
if [[ $engine == docker ]]; then memory_peak custom-renderer "$node" "$publisher"; fi
stage='verify detached renderer child and manifest-bound served asset'
dep "$node" bash -euc '
  pid=$(< "$1/cache/quartz-owner/handoff-descendant.pid")
  [[ "$pid" =~ ^[1-9][0-9]*$ && ! -e /proc/$pid ]]
' bash "$jobs/owner-alpha"
dep "$fixture" bash -euc 'curl -fsS --max-time 3 -H "Cookie: $(< /tmp/new.cookie)" "$1"' bash "$reader/handoff.css" > "$work/asset"
printf 'body{color:#eee}\n' | cmp - "$work/asset"
served_sha=$(sha256sum "$work/asset" | cut -d' ' -f1)
dep "$node" bun -e '
  import { createHash } from "node:crypto";
  import { readFileSync } from "node:fs";
  const [manifestPath, assetHash] = process.argv.slice(1);
  const root = manifestPath.slice(0, manifestPath.lastIndexOf("/"));
  const tree = JSON.parse(readFileSync(manifestPath)).site.outputTree;
  let length = 0;
  const hash = createHash("sha256");
  const paths = ["Garden/Note.html", "handoff.css", "index.html"];
  for (const name of paths) {
    const bytes = readFileSync(`${root}/${name}`);
    if (name === "handoff.css" && createHash("sha256").update(bytes).digest("hex") !== assetHash) process.exit(1);
    length += bytes.length;
    hash.update(`${name}\0${bytes.length}\0`).update(bytes);
  }
  if (tree.files !== paths.length || tree.bytes !== length || tree.digest !== `sha256:${hash.digest("hex")}`) process.exit(1);
' "$site" "$served_sha"
pass 'detached fixture child was gone before access; HTTP asset bytes matched the node-owned manifest tree'

stage='check custom reader and signer persistence through a second recreation'
manifest_hash=$(dep "$node" sha256sum "$site")
recreate_services
wait_for_site "$next_commit" one-app-fixture "$signed_note"
[[ $(dep "$node" sha256sum "$site") == "$manifest_hash" ]]
check_listeners recreated-custom-runtime
node_cannot_enroll
dep "$node" test ! -e /tmp/one-app-device.json
dep "$publisher" test ! -e /tmp/one-app-device.json
dep "$fixture" "${curl_flags[@]}" -f "$fake/_control/report" | jq -e '
  (.pushes | length) == 1 and (.routes | all(test("pages|actions|deployments|environments|workflows"; "i") | not))
' >/dev/null
pass 'retained custom site and enrolled device survived recreation without another build, re-enrollment or push'

if [[ $engine == docker && -n ${CYBERBASER_LAB_ASSEMBLED_RENDERER:-} ]]; then
  stage='build and serve with the real assembled renderer'
  assembled=$(realpath -e -- "$CYBERBASER_LAB_ASSEMBLED_RENDERER")
  [[ -f "$assembled/build" && -d "$assembled/node_modules" && -f "$assembled/quartz/bootstrap-cli.mjs" ]]
  renderer="$state/renderers/assembled-fixture"
  tar --exclude='./.git' --exclude='./.quartz-cache' --exclude='./quartz/.quartz-cache' -C "$assembled" -cf - . |
    timeout 90 docker exec -i cb-final2-node bash -euc 'umask 0077; mkdir -m 0700 "$1"; tar --no-same-owner -xf - -C "$1"; chmod 0700 "$1"' bash "$renderer"
  assembled_digest() {
    dep "$node" bash -euc 'cd -- "$1"; sha256sum build quartz.config.ts quartz/build.ts quartz/plugins/types.ts' bash "$renderer"
  }
  before=$(assembled_digest)
  dep "$node" bash -euc '
    umask 0077
    jq --arg dir "$2" --arg pin "$3" ".renderer = {name:\"assembled-fixture\",directory:\$dir,quartzCommit:\$pin,fingerprint:[\"build\",\"quartz.config.ts\",\"quartz/build.ts\"]}" "$1" > "$1.lab-next"
    mv -- "$1.lab-next" "$1"
  ' bash "$node_config" "$renderer" "$quartz_pin"
  wait_for changed_publisher
  recreate_services
  for ((attempt=0; attempt<180; attempt++)); do
    site_at "$next_commit" assembled-fixture && break
    sleep .5
  done
  site_at "$next_commit" assembled-fixture
  [[ $(assembled_digest) == "$before" ]]
  dep "$fixture" bash -euc 'curl -fsS --max-time 3 -H "Cookie: $(< /tmp/new.cookie)" "$1"' bash "$reader/garden/note" > "$work/assembled-page"
  /usr/bin/grep -F "$signed_note" "$work/assembled-page" >/dev/null
  /usr/bin/grep -F 'data-cb-node' "$work/assembled-page" >/dev/null
  memory_peak assembled "$node" "$publisher" cb-final2-reconciler "$fixture" "$forge_net"
  pass 'real assembled Quartz served the signed page with provenance and left its installed patch targets unchanged'
fi

stage='verify credential confinement and image exclusions'
no_canary dep "$node" /usr/bin/grep -aErq "$canaries" "$state" "$mirror" "$notes" "$jobs" /run/cyberbaser /tmp "$record"
no_canary dep "$publisher" /usr/bin/grep -aErq "$canaries" "$pub_config_dir" "$sock" /tmp "$record"
no_canary dep "$publisher" /usr/bin/grep -aErq 'whsCANARY|FAKEPEMCANARY' "$pubstate"
secrets_at=$(dep "$publisher" /usr/bin/grep -aErl 'cbsCANARY|gh[ur]_CANARY' "$pubstate" | sort)
[[ "$secrets_at" == "$(printf '%s\n' "$reg" "$token" | sort)" ]]
no_canary dep "$fixture" /usr/bin/grep -aErq "$canaries" /tmp
for container in "$node" "$publisher" "$fixture"; do
  "$engine" logs "$container" > "$work/log" 2>&1
  no_canary /usr/bin/grep -aEq "$canaries" "$work/log"
done
no_canary /usr/bin/grep -aEq "$canaries" "$work/browser"
# A clean run of the exact image, with no mounted lab paths, sees neither
# private state nor fixture code. The only renderer is the public pinned seed.
image_check() {
  if [[ $engine == docker ]]; then
    docker run --rm --name cb-final2-image-check --network none "${base[@]}" --memory 128m --memory-swap 128m --cpus 1 "$@"
  else
    podman run --rm --network none "${base[@]}" "$@"
  fi
}
image_check --entrypoint /usr/bin/bash "$image" -euc '
  test -z "$(ls -A /opt/cyberbaser/.workspace)"
  test ! -e /fixture && test ! -e /mnt/archives/resources.tar && test ! -e /usr/local/bin/git
  test ! -e /opt/cyberbaser/apps/owner-alpha/test && test ! -e /opt/cyberbaser/packaging/test
  jq -e "has(\"github\") == false and has(\"irohRelay\") == false" /etc/cyberbaser/install.json >/dev/null
  test -f /opt/cyberbaser/vendor/quartz/package.json
'
pass 'manifest secret and tokens only in publisher private state; no forge canaries in shared/node files or lab output; fixture absent from image'

stage='offline renderer gate'
if [[ $engine == docker ]]; then
  probe="$HERE/test/socket-denial.mjs"
  stage='reap adopted helper exits during a live build'
  status=0
  dep -i "$node" bash -euc '
    root=$(mktemp -d /opt/cyberbaser/.workspace/reap-probe.XXXXXXXX)
    trap '\''rm -rf -- "$root"'\'' EXIT
    mkdir "$root/build" "$root/output"
    /opt/cyberbaser/libexec/render-offline "$root/build" "$root/output" -- /usr/bin/bash -s -- "$root/build"
  ' < "$HERE/test/renderer-helper-reaping.sh" || status=$?
  [[ $status == 17 ]]
  pass '24 adopted helpers reaped while the renderer leader was alive; leader exit status preserved'
  stage='offline renderer syscall probes'
  dep -i "$node" bun - < "$probe"
  dep -i "$node" bash -euc '
    work=$(mktemp -d /opt/cyberbaser/.workspace/offline-probe.XXXXXXXX)
    trap '\''rm -rf -- "$work"'\'' EXIT
    mkdir "$work/output" "$work/tmp"
    TMPDIR=$work/tmp /opt/cyberbaser/libexec/render-offline "$work" "$work/output" -- /opt/cyberbaser/libexec/bun - --restricted
  ' < "$probe"
  pass 'renderer kernel filter refused AF_INET, AF_INET6, AF_NETLINK, AF_UNIX and connect; the unfiltered node could open all four families'
  dep "$node" bash -euc '
    [ "${HOME:?}" = /var/lib/cyberbaser/home ]
    exec /usr/bin/bash -euc "$1" landlock /opt/cyberbaser/libexec/render-offline /opt/cyberbaser/.workspace
  ' probe "$(< "$HERE/test/landlock-denial.sh")"
  pass 'Landlock under default Docker seccomp allowed build/output/private temp writes and refused parent-memory open, node Git config and shared /tmp writes; symlink rule failed closed'
  if dep "$node" /usr/bin/unshare --user --map-root-user --net -- /usr/bin/true > "$work/unshare" 2>&1; then
    printf 'NOTICE local Docker allowed the unused nested namespace launcher.\n'
  else
    /usr/bin/grep -Fx 'unshare: unshare failed: Operation not permitted' "$work/unshare"
    pass 'default Docker denies the old unshare launcher; no profile was relaxed'
  fi
  exit 0
fi
# Same two namespace flags, executable and node confinement as renderer-slot.js.
if dep "$node" /usr/bin/unshare --user --map-root-user --net -- /usr/bin/bash -euc '
  [[ -z "$(ip -4 route show)" && -z "$(ip -6 route show)" ]]
' > "$work/unshare" 2>&1; then
  pass 'offline renderer namespace launcher succeeded (not a renderer build)'
else
  printf 'BLOCKER offline renderer namespace launcher failed under confinement\n' >&2
  /usr/bin/grep -Fx 'unshare: unshare failed: Operation not permitted' "$work/unshare" >&2 || :
  blockers=1
fi
if ((blockers)); then printf 'FAIL deployment boundary; see the blockers above.\n' >&2; exit 1; fi
