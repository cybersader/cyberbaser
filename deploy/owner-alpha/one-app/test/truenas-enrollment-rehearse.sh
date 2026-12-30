#!/bin/bash
# Local rootful Docker only. Run under heavy-run --express. Like the ring
# rehearsal, layer a candidate from this checkout onto the pinned offline seed.
set -Eeuo pipefail
shopt -s inherit_errexit
umask 0077
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
repo=$(git -C "$here" rev-parse --show-toplevel)
export DOCKER_HOST=unix:///var/run/docker.sock COMPOSE_DISABLE_ENV_FILE=1
unset DOCKER_CONTEXT COMPOSE_FILE COMPOSE_PROFILES COMPOSE_ENV_FILES
base=cyberbaser:1dee514
base_id=sha256:5d189a778cd4ecc1bbdd4273a8e6dc977a54185d0c7bbe1b8ce8b9f51660a9e3
[[ $(docker image inspect --format '{{.Id}}' "$base") == "$base_id" ]]
security=$(docker info --format '{{json .SecurityOptions}}')
[[ $security != *rootless* && $security != *userns* ]]
scratch=$(mktemp -d /tmp/cb-enrollment.XXXXXXXX)
export TMPDIR=$scratch
pod=cb-enrollment-${scratch##*.}
pod=${pod,,}
candidate=localhost/cyberbaser-truenas:$pod
stage=build
image= active= data=
compose() { docker compose -p "$pod" -f "$scratch/lab.json" "$@"; }
# Privileges only for provisioning and reclaiming synthetic directory ownership.
helper() {
  docker run --rm --name "$pod-$1" --init --pull never --network none --read-only --cap-drop ALL \
    --cap-add CHOWN --cap-add DAC_OVERRIDE --cap-add FOWNER --user 0:0 --security-opt no-new-privileges \
    --memory 64m --memory-swap 64m --cpus 1 --pids-limit 32 \
    --mount "type=bind,src=$here/truenas/paths.tsv,dst=/paths,readonly" \
    --mount "type=bind,src=$work,dst=/fixture,readonly,bind-recursive=disabled" \
    --mount "type=bind,src=$data,dst=/lab,bind-recursive=disabled" --entrypoint /usr/bin/timeout "$image" \
    -s KILL 20 /usr/bin/bash -euc "$2" bash "${@:3}"
}
no_mounts() {
  [[ $scratch =~ ^/tmp/cb-enrollment\.[a-zA-Z0-9]{8}$ && $(realpath -e "$scratch") == "$scratch" ]] &&
    awk -v root="$scratch" '$5 == root || index($5, root "/") == 1 { exit 1 }' /proc/self/mountinfo
}
stop_lab() {
  if [[ -n $active ]]; then compose down --timeout 10 || return 1; active=; fi
  if [[ -n $data ]]; then
    no_mounts && helper reclaim '
      find /lab -xdev -depth -type d -exec chmod u+rwx -- {} + -exec chown -- "$1:$2" {} +
    ' "$UID" "$(id -g)" || return 1
    data=
  fi
}
cleanup() {
  local status=$? failed=0
  trap - EXIT
  if ((status)); then
    printf 'FAIL %s\n' "$stage" >&2
    if [[ -n $active ]]; then
      compose ps -a --format '{{.Service}} {{.State}} {{.ExitCode}}' >&2 || true
      compose logs --no-color --tail 8 | grep -Ei 'restart|changed|error|fail|refus|unsafe|invalid|unavailable|requires|cannot|not |denied' | grep -Eiv 'token|https?://|secret|code=' >&2 || true
    fi
  fi
  stop_lab || failed=1
  if [[ -n $image && $(docker image inspect --format '{{.Id}}' "$candidate") == "$image" ]]; then
    docker image rm "$candidate" >/dev/null || failed=1
  fi
  if ((!failed)) && no_mounts; then rm -rf --one-file-system -- "$scratch" || failed=1; else failed=1; fi
  if ((failed)); then printf 'FAIL cleanup, inspect %s\n' "$scratch" >&2; exit 1; fi
  printf 'PASS removed disposable roles, candidate and staging directory\n'
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'printf "FAIL line %d\n" "$LINENO" >&2' ERR
[[ -z $(docker ps -aq --filter "label=com.docker.compose.project=$pod") ]]
if docker image inspect "$candidate" >/dev/null 2>&1; then exit 1; fi
# Keep dependencies and compiler output out of the checkout. As in build-image.sh,
# take only tracked build inputs and install frozen dependencies without scripts.
src=$scratch/source context=$scratch/context
mkdir -p "$src" "$context/resources"
git -C "$repo" archive HEAD -- packaging/{build.js,src,systemd} apps/{owner-alpha,account-free-intake} packages \
  renderers/quartz-cyberbase deploy/owner-alpha/one-app/{container-init.sh,install.json,render-offline.c} | tar -xC "$src"
git -C "$src" init -q --template=
git -C "$src" add -f -- packaging apps packages renderers
for app in owner-alpha account-free-intake; do
  (cd "$src/apps/$app" && unshare --user --map-root-user --net -- bun install --frozen-lockfile --ignore-scripts --production --prefer-offline)
done
ln -s apps/owner-alpha/node_modules "$src/node_modules"
pack=$src/deploy/owner-alpha/one-app
mkdir -p "$pack/test" "$pack/truenas"
cp "$here"/{compose.yaml,Containerfile} "$pack/"
cp "$here"/truenas/{compose*.yaml,paths.tsv} "$pack/truenas/"
cp "$here"/test/*.test.js "$pack/test/"
(cd "$repo" && bun test deploy/owner-alpha/test/structure.test.js)
(cd "$src" && bun test deploy/owner-alpha/one-app/test/ && bun packaging/build.js --outfile "$context/cyberbaser")
install -m 0600 "$here/test/truenas-enrollment-fixture.mjs" "$pack/test/fixture.mjs"
fixture() { bun "$pack/test/fixture.mjs" "$1" "$work" "${@:2}"; }
chmod 0755 "$context/resources" "$context/cyberbaser"
(umask 022; tar --no-same-owner -xf "$src/packaging/dist/resources.tar" -C "$context/resources")
install -m 0755 "$src/packaging/dist/render-offline" "$pack/container-init.sh" "$context/"
jq '.port = 4517 | .reach = "relay-only"' "$pack/install.json" > "$context/install.json"
chmod 0644 "$context/install.json"
printf 'FROM %s\nCOPY resources/ /opt/cyberbaser/\nCOPY cyberbaser /opt/cyberbaser/bin/cyberbaser\nCOPY render-offline /opt/cyberbaser/libexec/render-offline\nCOPY container-init.sh /usr/local/bin/cyberbaser-container-init\nCOPY install.json /etc/cyberbaser/install.json\n' "$base" > "$context/Dockerfile"
DOCKER_BUILDKIT=0 docker build --pull=false --network=none --memory=1g --memory-swap=1g --cpu-quota=100000 \
  --tag "$candidate" "$context" >/dev/null
image=$(docker image inspect --format '{{.Id}}' "$candidate")
program=/opt/cyberbaser/bin/cyberbaser
state=/var/lib/cyberbaser-publisher
checkpoint=$state-checkpoint

provision() {
  work=$scratch/$mode
  data=$work/data
  mkdir -p "$data"
  helper initialize '
    while read -r rel uid gid mode; do
      [[ $rel == "#" ]] && continue
      [[ $rel == . ]] || mkdir -- "/lab/$rel"
      chmod "$mode" "/lab/$rel"; chown "$uid:$gid" "/lab/$rel"
    done < /paths
    install -d -m 0700 -o 65532 -g 65530 /lab/node/state/iroh
    install -d -m 0710 -o 65532 -g 65530 /lab/shared/workspace/owner-alpha{,/store}
    install -d -m 0770 -o 65532 -g 65530 /lab/shared/workspace/owner-alpha/store/jobs
  ' < /dev/null
  local publisher
  publisher=$(docker run --rm --name "$pod-identity" --init --pull never --network none --read-only --cap-drop ALL \
    --user 65533:65530 --security-opt no-new-privileges --memory 128m --memory-swap 128m --cpus 1 --pids-limit 32 \
    --mount "type=bind,src=$data/publisher/state,dst=$state" --mount "type=bind,src=$data/publisher/checkpoint,dst=$checkpoint" \
    --entrypoint /usr/bin/timeout "$image" -s KILL 15 "$program" publisher ring-site)
  [[ $publisher =~ ^[a-f0-9]{64}$ ]]
  fixture provision "$mode" "$publisher"
  helper seed '
    install -m 0600 -o 65532 -g 65530 /fixture/config /lab/node/config/owner-alpha.json
    install -m 0600 -o 65532 -g 65530 /fixture/sites.json /lab/node/config/sites.json
    install -m 0600 -o 65532 -g 65530 /fixture/iroh /lab/node/state/iroh/iroh-node.json
    install -m 0400 -o 65532 -g 65530 /fixture/pins /lab/node/enrollment-pins.json
    install -d -m 0750 -o 0 -g 65530 /lab/publisher/enrollment
    install -m 0440 -o 0 -g 65530 /fixture/anchor /lab/publisher/enrollment/policy.json
    if [[ $1 == better-auth ]]; then
      install -d -m 0700 -o 0 -g 0 /lab/auth
      install -m 0440 -o 0 -g 65531 /fixture/anchor /lab/auth/policy.json
      install -d -m 0700 -o 65531 -g 65531 /lab/auth/state
      install -d -m 0500 -o 65531 -g 65531 /lab/auth/secrets
      install -m 0400 -o 65531 -g 65531 /fixture/{session,console.pk8} /lab/auth/secrets/
      install -d -m 0750 -o 65533 -g 65531 /lab/shared/auth-socket
      install -d -m 0750 -o 65531 -g 65529 /lab/auth/ingress
    fi
  ' "$mode"
  docker run --rm --name "$pod-notes" --init --pull never --network none --read-only --cap-drop ALL \
    --user 65532:65530 --security-opt no-new-privileges --memory 64m --memory-swap 64m --cpus 1 --pids-limit 32 \
    --mount "type=bind,src=$data/shared/notes,dst=/notes" --entrypoint /usr/bin/timeout "$image" -s KILL 15 /usr/bin/bash -euc '
      git init -q -b main /notes/notes; cd /notes/notes
      git -c user.name=Lab -c user.email=lab@example.test commit -qm initial --allow-empty
      git remote add origin https://github.com/lab-owner/lab-notes.git
      git update-ref refs/remotes/origin/main HEAD; git branch -q -u origin/main'
  docker run --rm --name "$pod-mirror" --init --pull never --network none --read-only --cap-drop ALL \
    --user 65533:65530 --security-opt no-new-privileges --memory 64m --memory-swap 64m --cpus 1 --pids-limit 32 \
    --mount "type=bind,src=$data/shared/notes,dst=/notes,readonly" --mount "type=bind,src=$data/shared/mirror,dst=/mirror" \
    --entrypoint /usr/bin/timeout "$image" -s KILL 15 /usr/bin/bash -euc '
      umask 0027; git init -q --bare -b main --template= /mirror/notes.git; cd /mirror/notes.git
      git -c safe.directory=/notes/notes/.git -c protocol.file.allow=always fetch -q --no-write-fetch-head --no-auto-maintenance /notes/notes main:main'
}

render() {
  CYBERBASER_BOOTSTRAP=$mode CYBERBASER_DATA=$data CYBERBASER_REACH=relay-only CYBERBASER_ENROLLMENT_RELAY='' \
    CYBERBASER_ENROLLMENT_TICKET=$(jq -r .ticket "$work/public") CYBERBASER_AUTH_PUBLIC_KEY=$(jq -r .authPublicKey "$work/public") \
    CYBERBASER_AUTH_EPOCH=$(jq -r .authEpoch "$work/public") bash "$here/truenas/bundle.sh" --render-compose "$image" > "$work/compose.yaml"
  docker compose -f "$work/compose.yaml" config --format json > "$work/rendered"
  jq -e --arg mode "$mode" --arg image "$image" --arg data "$data/" '
    .services as $s | ($mode == "better-auth") as $auth |
    ($s | keys) == ((if $auth then ["auth"] else [] end) + ["config-reconciler","node","publisher"])
    and ($s.node.network_mode == "host" and ($s.publisher.networks|keys) == ["default"] and $s["config-reconciler"].network_mode == "none")
    and ([$s.node.user,$s.publisher.user,$s["config-reconciler"].user] == ["65532:65530","65533:65530","0:0"])
    and $s.node.cap_add == null and $s.publisher.cap_add == null and $s["config-reconciler"].cap_add == ["CHOWN","DAC_OVERRIDE"]
    and all($s[]; .image == $image and .pull_policy == "never" and .ports == null and .expose == null and .read_only
      and .restart == "unless-stopped" and .init and .mem_limit == .memswap_limit
      and .cap_drop == ["ALL"] and .security_opt == ["no-new-privileges:true"] and (.privileged|not)
      and all(.volumes[]; .type == "bind" and (.source|startswith($data))))
    and ($s.node.volumes|length) == 7 and ($s["config-reconciler"].volumes|length) == 2
    and ($s.publisher.volumes|length) == (if $auth then 9 else 8 end)
    and any($s.node.volumes[]; .source == $data+"node/enrollment-pins.json" and .read_only)
    and any($s.publisher.volumes[]; .source == $data+"publisher/enrollment" and .read_only)
    and (if $auth then $s.auth.network_mode == "none" and $s.auth.user == "65531:65531" and $s.auth.cap_add == null
      and ($s.auth.tmpfs|any(startswith("/tmp:"))) and ([$s.auth.volumes[].source | ltrimstr($data)]|sort) ==
      ["auth/ingress","auth/policy.json","auth/secrets","auth/state","shared/auth-socket"] else true end)' "$work/rendered" >/dev/null
  # Never join host networking or create the resolved release's default bridge.
  jq 'del(.name,.networks,.services.publisher.networks) | .services.node.network_mode = "none" |
    .services.publisher.network_mode = "none" |
    .services[] |= (.restart = "no" | .entrypoint = ["/usr/bin/timeout","-s","KILL","90","/usr/local/bin/cyberbaser-container-init"])' \
    "$work/rendered" > "$scratch/lab.json"
  # Even if the caller dies, the daemon cannot leave a workload running.
  compose config --format json | jq -e 'all(.services[]; (.mem_limit|tonumber) > 0 and (.cpus|tonumber) > 0 and .pids_limit > 0)' >/dev/null
  active=1
}

# Only run probes against this project's immutable, inspected, capped IDs.
bounded_id() {
  local id
  id=$(compose ps -q "$1")
  [[ $id =~ ^[a-f0-9]{64}$ ]]
  docker inspect "$id" | jq -e --arg image "$image" --arg pod "$pod" '.[0] | .Image == $image
    and .Config.Labels["com.docker.compose.project"] == $pod and .HostConfig.Memory > 0
    and .HostConfig.NanoCpus > 0 and .HostConfig.PidsLimit > 0' >/dev/null
  printf '%s\n' "$id"
}
dep() { bun "$pack/test/fixture.mjs" exec "$pod" "$@"; }
wait_for() {
  local i
  for ((i=0;i<40;i++)); do
    "$@" >/dev/null 2>&1 && return 0
    [[ $(docker inspect -f '{{.State.Running}}' "$2") == true ]] || return 1
    sleep .25
  done
  return 1
}
metadata() { [[ $(dep "$1" stat -c '%u:%g:%a' "$2") == "$3" ]]; }
admin() {
  local -a input=()
  if [[ $1 == ring-import ]]; then input=(-i); fi
  dep "${input[@]}" --user 65533:65530 "$pub" "$program" publisher "$@"
}
clock() { dep "$pub" jq -ce '.data | select(.at > 0)' "$checkpoint/admin-clock.json"; }
healthy() {
  local ids
  mapfile -t ids < <(compose ps -aq)
  [[ ${#ids[@]} == "$count" ]]
  docker inspect "${ids[@]}" | jq -e --arg image "$image" --slurpfile rendered "$work/rendered" '
    all(.[]; .Config.Labels["com.docker.compose.service"] as $name | $rendered[0].services[$name] as $role |
      .Image == $image and .RestartCount == 0 and .State.Running and .State.Error == "" and .Config.User == $role.user
      and (.State.OOMKilled|not) and .HostConfig.ReadonlyRootfs and .HostConfig.NetworkMode == "none"
      and .HostConfig.CapDrop == ["ALL"] and (.HostConfig.PortBindings|length) == 0
      and (.HostConfig.SecurityOpt|any(startswith("no-new-privileges")))
      and ([.Mounts[]|select(.Type == "bind")|[.Source,.Destination,.RW]]|sort) ==
          ([$role.volumes[]|[.source,.target,(.read_only|not)]]|sort))' >/dev/null
  compose logs --no-color --no-log-prefix | awk 'tolower($0) ~ /failed|refused|error|not reconciled|restarting/ { bad=1 } END { exit bad }'
}
start() {
  compose up -d --no-deps config-reconciler
  local reconciler
  reconciler=$(bounded_id config-reconciler)
  wait_for dep "$reconciler" test -f "$state-config/owner-alpha.json"
  wait_for dep "$reconciler" test -f "$state-config/sites.json"
  compose up -d
  pub=$(bounded_id publisher)
  node=$(bounded_id node)
  wait_for dep "$pub" test -S /run/cyberbaser-publisher/publisher.sock.owners
  wait_for dep "$node" test -S /run/cyberbaser/review.sock
  metadata "$node" /etc/cyberbaser/node-pins.json 65532:65530:400
  metadata "$pub" /etc/cyberbaser/enrollment/policy.json 0:65530:440
  dep "$node" test ! -e /etc/cyberbaser/enrollment
  if [[ $mode == better-auth ]]; then
    auth=$(bounded_id auth)
    wait_for dep "$auth" test -S /run/cyberbaser-ingress/auth.sock
  fi
  healthy
}
refused() {
  if admin "$@" > "$work/refusal" 2>&1; then return 1; fi
  [[ $(<"$work/refusal") == 'Owner administration refused. Check the installed key authority and arguments.' ]]
}
# A row in a lab-only table distinguishes a retained DB from an empty file
# reinitialized successfully at the same path. Never touch credential tables.
db_marker() {
  dep "$auth" bun -e '
    import { Database } from "bun:sqlite";
    const db = new Database("/var/lib/cyberbaser-auth/accounts.sqlite", {readwrite:true});
    if (process.argv[1] === "seed") db.exec("CREATE TABLE rehearsal AS SELECT hex(randomblob(16)) AS marker");
    if (db.query("PRAGMA quick_check").get().quick_check !== "ok") process.exit(1);
    console.log(db.query("SELECT marker FROM rehearsal").get().marker);
    db.close();' "$1"
}
check_auth() {
  local db=/var/lib/cyberbaser-auth/accounts.sqlite ingress=/run/cyberbaser-ingress/auth.sock header
  metadata "$auth" /var/lib/cyberbaser-auth 65531:65531:700
  metadata "$auth" "$db" 65531:65531:600
  metadata "$auth" "$ingress" 65531:65529:660
  metadata "$auth" /run/cyberbaser-auth/publisher.sock 65533:65531:660
  dep "$auth" bash -euc '
    [[ $(stat -fc %T /tmp) == tmpfs ]]
    [[ $(stat -c %u:%g:%a /etc/cyberbaser/auth-policy.json) == 0:65531:440 ]]
    [[ $(stat -c %u:%g:%a /etc/cyberbaser/auth-secrets) == 65531:65531:500 ]]
    for file in /etc/cyberbaser/auth-secrets/{session,console.pk8}; do [[ $(stat -c %u:%g:%a "$file") == 65531:65531:400 ]]; done
    for file in "$1"*; do [[ $(stat -c %u:%g:%a "$file") == 65531:65531:600 ]]; done
    grep -aq "^SQLite format 3" "$1"' bash "$db"
  fixture peers "$node" "$auth"
  local -a get=(dep --user 65532:65529 "$auth" curl -sS --max-time 5 --unix-socket "$ingress" -o /dev/null http://auth.example.test/)
  "${get[@]}" -D - | tr -d '\r' > "$work/headers"
  grep -Eq '^HTTP/1.1 200 ' "$work/headers"
  grep -Fxiq 'Cache-Control: no-store' "$work/headers"
  grep -Fxiq 'Referrer-Policy: no-referrer' "$work/headers"
  grep -Fxiq "Content-Security-Policy: default-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'self'" "$work/headers"
  for header in 'X-Real-IP: 192.0.2.1' 'X-Forwarded-For: 192.0.2.1' 'Tailscale-User-Login: lab'; do
    [[ $("${get[@]}" -H "$header" -w '%{http_code}') =~ ^40[03]$ ]]
  done
  healthy
}

for mode in oidc-device better-auth; do
  stage="$mode provisioning"
  count=3 kind=oidc-device
  if [[ $mode == better-auth ]]; then count=4 kind=passkey; fi
  provision
  stage="$mode bundle and startup"
  render
  start
  stage="$mode publisher administration"
  admin enroll-status | jq -e --arg kind "$kind" '.mode == $kind and .armed == false and .pinned == false' >/dev/null
  admin enroll-arm | jq -e '.armed and (.pinned|not)' >/dev/null
  if [[ $mode == oidc-device ]]; then admin enroll-window 15 | jq -e '.window | .closesAt - .opensAt == 900000' >/dev/null; fi
  admin enroll-link | fixture link
  refused ring-import "$(<"$work/pin")" < "$work/history"
  refused enroll-code
  if [[ $mode == better-auth ]]; then
    stage='auth confinement, peer and HTTP checks'
    check_auth
    marker=$(db_marker seed)
    [[ $marker =~ ^[A-F0-9]{32}$ ]]
    stage='auth and publisher in-place restart'
    compose restart --timeout 10 publisher auth
    wait_for dep "$pub" test -S /run/cyberbaser-auth/publisher.sock
    wait_for dep "$auth" test -S /run/cyberbaser-ingress/auth.sock
    admin enroll-status | jq -e '.armed and (.pinned|not)' >/dev/null
    [[ $(db_marker read) == "$marker" ]]
    check_auth
  fi
  stage="$mode restart and persistence"
  before=$(clock)
  old=$pub
  healthy
  compose down --timeout 10
  start
  [[ $old != "$pub" ]]
  admin enroll-status | jq -e '.armed and (.pinned|not) and .window != null' >/dev/null
  clock | jq -e --argjson before "$before" '.epoch == $before.epoch and .at >= $before.at' >/dev/null
  if [[ $mode == better-auth ]]; then
    [[ $(db_marker read) == "$marker" ]]
    check_auth
    printf 'PASS SQLite continuity, signed review, pre-frame wrong-UID EOF and ingress header checks before and after restart and recreation\n'
  fi
  healthy
  stop_lab
  printf 'PASS %s: %d isolated services, public-only profile, legacy refusals, armed clock and recreation\n' "$mode" "$count"
done
