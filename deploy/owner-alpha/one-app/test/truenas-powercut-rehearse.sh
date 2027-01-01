#!/bin/bash
# Throwaway 4-role TrueNAS power-cut rehearsal on local rootful Docker.
# All created containers, images and networks carry the prefix "cb-rehearse-".
# Removes every cb-rehearse-* artifact it creates on exit.
#
# Rehearses:
#   0. Old code (7b42122 socket-ownership.js) reproducing the real reboot loop
#      when leftover sockets remain and the mount device number changes.
#   1. Upgrade from 7b42122 to HEAD over the same data directory (forward compat)
#      + real Chromium virtual UV authenticator passkey certification & sign-in.
#   2. Five simultaneous SIGKILL + device-number-change rounds on HEAD in
#      different start orders (auth before publisher, node before publisher,
#      cut during a publish, cut during a state write, auth first / node last),
#      verifying after EVERY round:
#        - HTTP 200 on / over /run/cyberbaser-ingress/auth.sock
#        - real Chromium virtual UV authenticator passkey sign-in
#        - real ring-signed publish to local fake GitHub remote exactly once
#        - single-publisher exclusivity (no two publishers run together)
#        - exact recovery duration in milliseconds
#   3. Downgrade from HEAD back to 7b42122 on the same data directory (rollback compat).
#   4. Missing-network-at-boot check (forge stopped during startup -> services still
#      boot cleanly and publish once forge returns).
set -Eeuo pipefail
shopt -s inherit_errexit
umask 0077

here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
repo=$(git -C "$here" rev-parse --show-toplevel)
bun_bin=$(realpath "$(command -v bun)")
export DOCKER_HOST=unix:///var/run/docker.sock COMPOSE_DISABLE_ENV_FILE=1
unset DOCKER_CONTEXT COMPOSE_FILE COMPOSE_PROFILES COMPOSE_ENV_FILES

base=cyberbaser:a95bc34
base_id=$(docker image inspect --format '{{.Id}}' "$base")
[[ $base_id =~ ^sha256:[0-9a-f]{64}$ ]]
security=$(docker info --format '{{json .SecurityOptions}}')
[[ $security != *rootless* && $security != *userns* ]]

mode=all
env_file=
if [[ ${1:-} == --phase ]]; then
  mode=${2:?missing phase name (build|setup|rounds12|rounds34|commitcuts|round5clock|final|offline)}
  env_file=${3:?missing env file path}
fi

keep_built_images=0
keep_state_on_exit=0
if [[ $mode == rounds12 || $mode == rounds34 || $mode == commitcuts || $mode == round5clock || $mode == final ]]; then
  # shellcheck disable=SC1090
  source "$env_file"
  [[ $scratch =~ ^/tmp/cb-rehearse\.[a-zA-Z0-9]{8}$ && -d $scratch ]]
  [[ $cand_tag =~ ^cb-rehearse-candidate:[a-z0-9]{8}$ && $old_tag =~ ^cb-rehearse-old:[a-z0-9]{8}$ ]]
  export TMPDIR=$scratch
  cand_id=$(docker image inspect --format '{{.Id}}' "$cand_tag")
  old_id=$(docker image inspect --format '{{.Id}}' "$old_tag")
  forge_started=1
  active_file=$scratch/cand.json
else
  scratch=$(mktemp -d /tmp/cb-rehearse.XXXXXXXX)
  export TMPDIR=$scratch
  suffix=${scratch##*.}
  suffix=${suffix,,}
  pod="cb-rehearse-$suffix"
  cand_tag="cb-rehearse-candidate:$suffix"
  old_tag="cb-rehearse-old:$suffix"
  if [[ $mode == setup || $mode == offline ]]; then
    # shellcheck disable=SC1090
    source "$env_file"
    [[ $cand_tag =~ ^cb-rehearse-candidate:[a-z0-9]{8}$ && $old_tag =~ ^cb-rehearse-old:[a-z0-9]{8}$ ]]
    cand_id=$(docker image inspect --format '{{.Id}}' "$cand_tag")
    old_id=$(docker image inspect --format '{{.Id}}' "$old_tag")
  fi
  forge_name="${pod}-forge"
  forge_started=0
  active_file=
fi
program=/opt/cyberbaser/bin/cyberbaser
state=/var/lib/cyberbaser-publisher
checkpoint=$state-checkpoint
data=$scratch/data
work=$scratch/work
mkdir -p "$data" "$work" "$scratch/fixture"
chmod 0755 "$scratch/fixture"

stage=init
cand_id=${cand_id:-}
old_id=${old_id:-}

compose() { docker compose -p "$pod" -f "$active_file" "$@"; }

no_mounts() {
  [[ $scratch =~ ^/tmp/cb-rehearse\.[a-zA-Z0-9]{8}$ && $(realpath -e "$scratch") == "$scratch" ]] &&
    ! findmnt -rn -o TARGET | awk -v root="$scratch" '$0 == root || index($0, root "/") == 1 { found=1 } END { exit !found }'
}

helper() {
  local name=$1 img=$2 script=$3
  shift 3
  docker run --rm --name "${pod}-${name}" --init --pull never --network none --read-only --cap-drop ALL \
    --cap-add CHOWN --cap-add DAC_OVERRIDE --cap-add FOWNER --user 0:0 --security-opt no-new-privileges \
    --memory 64m --memory-swap 64m --cpus 1 --pids-limit 32 \
    --mount "type=bind,src=$here/truenas/paths.tsv,dst=/paths,readonly" \
    --mount "type=bind,src=$work,dst=/fixture,readonly,bind-recursive=disabled" \
    --mount "type=bind,src=$data,dst=/lab,bind-recursive=disabled" \
    --entrypoint /usr/bin/timeout "$img" -s KILL 25 /usr/bin/bash -euc "$script" bash "$@"
}

cleanup() {
  local status=$? failed=0
  trap - EXIT
  if (( keep_state_on_exit && status == 0 )); then
    printf 'PHASE_OK mode=%s state=%s\n' "$mode" "$env_file"
    exit 0
  fi
  if ((status)); then
    printf 'FAIL stage=%s\n' "$stage" >&2
    if ((forge_started)); then
      printf -- '--- forge logs ---\n' >&2
      docker logs --tail 20 "$forge_name" >&2 || true
    fi
    if [[ -n $active_file && -f $active_file ]]; then
      compose ps -a --format '{{.Service}} {{.State}} exit={{.ExitCode}}' >&2 || true
      compose logs --no-color --tail 15 >&2 || true
    fi
  fi
  if [[ -n $active_file && -f $active_file ]]; then
    compose down --timeout 2 >/dev/null 2>&1 || failed=1
  fi
  if ((forge_started)); then
    docker unpause "$forge_name" >/dev/null 2>&1 || true
    docker rm -f "$forge_name" >/dev/null 2>&1 || failed=1
  fi
  # Remove any stray helper container with our prefix.
  local stray
  stray=$(docker ps -aq --filter "name=^/${pod}-" || true)
  if [[ -n $stray ]]; then docker rm -f $stray >/dev/null 2>&1 || failed=1; fi
  # Reclaim synthetic data directory ownership using the base image before rm.
  if [[ -d $data ]]; then
    if no_mounts; then
      helper reclaim "$base" 'find /lab -xdev -depth -type d -exec chmod u+rwx -- {} + -exec chown -- "$1:$2" {} +' "$UID" "$(id -g)" >/dev/null 2>&1 || failed=1
    else
      failed=1
    fi
  fi
  if (( !keep_built_images || status != 0 )); then
    for img_ref in "$cand_tag" "$old_tag"; do
      if docker image inspect "$img_ref" >/dev/null 2>&1; then
        docker image rm -f "$img_ref" >/dev/null || failed=1
      fi
    done
    if [[ $mode != all && -n $env_file && -f $env_file ]]; then rm -f -- "$env_file" || true; fi
  fi
  if ((!failed)) && no_mounts; then
    rm -rf --one-file-system -- "$scratch" || failed=1
  else
    failed=1
  fi
  if ((failed)); then
    printf 'FAIL cleanup, inspect %s\n' "$scratch" >&2
    exit 1
  fi
  if (( keep_built_images && status == 0 )); then
    printf 'BUILD_ONLY_OK images=%s %s\n' "$cand_tag" "$old_tag"
  else
    printf 'CLEANUP_OK removed all %s containers and %s / %s images\n' "$pod" "$cand_tag" "$old_tag"
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'printf "FAIL line=%d stage=%s\n" "$LINENO" "$stage" >&2' ERR

# Build one offline layered image from a given git revision onto $base.
build_rev_image() {
  local rev=$1 tag=$2 label=$3
  local src=$scratch/src-$label ctx=$scratch/ctx-$label
  mkdir -p "$src" "$ctx/resources"
  git -C "$repo" archive "$rev" -- packaging/{build.js,src,systemd} apps/{owner-alpha,account-free-intake} packages \
    renderers/quartz-cyberbase deploy/owner-alpha/one-app/{container-init.sh,install.json,render-offline.c} | tar -xC "$src"
  git -C "$src" init -q --template=
  git -C "$src" add -f -- packaging apps packages renderers
  # Reuse offline workspace node_modules via frozen offline bun install (no network).
  for app in owner-alpha account-free-intake; do
    (cd "$src/apps/$app" && unshare --user --map-root-user --net -- bun install --frozen-lockfile --ignore-scripts --production --prefer-offline >/dev/null)
  done
  ln -s apps/owner-alpha/node_modules "$src/node_modules"
  (cd "$src" && bun packaging/build.js --outfile "$ctx/cyberbaser" >/dev/null)
  chmod 0755 "$ctx/resources" "$ctx/cyberbaser"
  (umask 022; tar --no-same-owner -xf "$src/packaging/dist/resources.tar" -C "$ctx/resources")
  local pack=$src/deploy/owner-alpha/one-app
  install -m 0755 "$src/packaging/dist/render-offline" "$pack/container-init.sh" "$ctx/"
  jq '.port = 4517 | .reach = "relay-only" | .irohRelay = "none" | .github = {origin: "http://127.0.0.1:48080"}' \
    "$pack/install.json" > "$ctx/install.json"
  chmod 0644 "$ctx/install.json"
  cat > "$ctx/Dockerfile" <<EOF
FROM $base
COPY resources/ /opt/cyberbaser/
COPY cyberbaser /opt/cyberbaser/bin/cyberbaser
COPY render-offline /opt/cyberbaser/libexec/render-offline
COPY container-init.sh /usr/local/bin/cyberbaser-container-init
COPY install.json /etc/cyberbaser/install.json
EOF
  DOCKER_BUILDKIT=0 docker build --pull=false --network=none --memory=1g --memory-swap=1g --cpu-quota=100000 \
    --tag "$tag" "$ctx" >/dev/null
  docker image inspect --format '{{.Id}}' "$tag"
}

if [[ $mode == all || $mode == build ]]; then
  stage='build candidate (HEAD) and baseline (7b42122) images offline'
  t0=$(date +%s%3N)
  cand_id=$(build_rev_image HEAD "$cand_tag" cand)
  old_id=$(build_rev_image 7b42122 "$old_tag" old)
  printf 'STEP built images in %dms (candidate=%s old=%s)\n' "$(( $(date +%s%3N) - t0 ))" "${cand_id:7:12}" "${old_id:7:12}"
  if [[ $mode == build ]]; then
    printf 'cand_tag=%q\nold_tag=%q\n' "$cand_tag" "$old_tag" > "$env_file"
    keep_built_images=1
    exit 0
  fi
fi

fixture() { bun "$here/test/truenas-powercut-fixture.mjs" "$1" "$work" "${@:2}"; }

if [[ $mode == all || $mode == setup || $mode == offline ]]; then
# Build node-side durable-job helper (bundled outside image, mounted read-only into node).
cat > "$scratch/node-job-src.mjs" <<EOF
process.umask(0o007);
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { loadOwnerAlphaConfig } from '$repo/apps/owner-alpha/src/config.js';
import { loadDurableJob, transitionDurableJob } from '$repo/apps/owner-alpha/src/job-state.js';
import { attachOwnerApproval, createSaveHandler, pipelineArtifactPaths } from '$repo/apps/owner-alpha/src/pipeline.js';
import { requestPublication } from '$repo/apps/owner-alpha/src/publisher/client.js';
import { storeContextFromConfig } from '$repo/apps/owner-alpha/src/store.js';

const configFile = '/var/lib/cyberbaser/config/owner-alpha.json';
const projectRoot = '/opt/cyberbaser';
const socketPath = '/run/cyberbaser-publisher/publisher.sock';
const note = 'Garden/Note.md';
const [cmd, jobId, marker] = process.argv.slice(2);
const config = await loadOwnerAlphaConfig(configFile);
const context = storeContextFromConfig(config, projectRoot);

if (cmd === 'stage-edit') {
  const text = readFileSync(path.join(config.repository.checkout, note), 'utf8');
  const prevLine = text.trim().split('\n').pop() || 'Synthetic initial content.';
  const nextText = \`# Lab note\n\nSynthetic round \${marker} content.\n\`;
  const save = createSaveHandler({
    config,
    projectRoot,
    dependencies: {
      async runPreApplyChecks() { return { ok: true, rendered: { witnesses: { old: prevLine, new: \`Synthetic round \${marker} content.\` } } }; },
    },
  });
  let result;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const pending = save.startEdit({ jobId, renderer: { relativePath: note, slug: 'Garden/Note' }, editedText: nextText });
      await pending.accepted;
      result = await pending.completion;
      break;
    } catch (error) {
      if (error?.code === 'lock-busy' && attempt + 1 < 60) {
        await new Promise((r) => setTimeout(r, 250));
        continue;
      }
      throw error;
    }
  }
  if (result.state !== 'awaiting-approval') throw new Error(\`unexpected state: \${result.state} failure=\${JSON.stringify(result.failure ?? null)}\`);
  const committed = JSON.parse(readFileSync(path.join(context.storeRoot, pipelineArtifactPaths(jobId).committed), 'utf8'));
  console.log(JSON.stringify({ ok: true, commit: committed.result.commit }));
} else if (cmd === 'attach-and-push') {
  const record = JSON.parse(readFileSync(0, 'utf8'));
  await attachOwnerApproval({ context, config, jobId, record });
  await transitionDurableJob(context, jobId, 'pushing', { at: new Date().toISOString(), reason: 'owner-approval-attached' });
  console.error('PUSHING');
  const result = await requestPublication({ socketPath, jobId, timeoutMs: 30_000 });
  if (marker !== 'cut') {
    for (const next of ['pushed', 'discovering-run', 'run-bound', 'monitoring-deployment', 'deployment-succeeded', 'verifying-live', 'live-confirmed', 'rebuilding-local', 'completed']) {
      await transitionDurableJob(context, jobId, next, { at: new Date().toISOString(), reason: 'lab-round-settled' });
    }
  }
  console.log(JSON.stringify({ ok: true, result }));
} else if (cmd === 'stage-commit-cut') {
  const cutPoint = process.argv[5];
  const text = readFileSync(path.join(config.repository.checkout, note), 'utf8');
  const prevLine = text.trim().split('\n').pop() || 'Synthetic initial content.';
  const nextText = \`# Lab note\n\nSynthetic round \${marker} content.\n\`;
  const gitDir = path.join(config.repository.checkout, '.git');
  const save = createSaveHandler({
    config,
    projectRoot,
    dependencies: {
      async runPreApplyChecks() { return { ok: true, rendered: { witnesses: { old: prevLine, new: \`Synthetic round \${marker} content.\` } } }; },
      async commitAppliedCandidate({ checkout, application, branch, commitMessagePrefix }) {
        if (cutPoint === 'after-index-lock') {
          writeFileSync(path.join(gitDir, 'index.lock'), '', { mode: 0o600 });
        } else if (cutPoint === 'before-commit-written') {
          execFileSync('git', ['-C', checkout, 'add', '--', application.sourcePath]);
          writeFileSync(path.join(gitDir, 'HEAD.lock'), '', { mode: 0o600 });
          writeFileSync(path.join(gitDir, 'refs', 'heads', \`\${branch}.lock\`), '', { mode: 0o600 });
        } else if (cutPoint === 'after-commit-written') {
          execFileSync('git', ['-C', checkout, 'add', '--', application.sourcePath]);
          execFileSync('git', ['-C', checkout, 'commit', '--no-gpg-sign', '-qm', \`\${commitMessagePrefix} \${application.sourcePath}\`]);
          writeFileSync(path.join(gitDir, 'HEAD.lock'), '', { mode: 0o600 });
        } else {
          throw new Error(\`unknown cutPoint: \${cutPoint}\`);
        }
        process.kill(process.pid, 'SIGKILL');
      },
    },
  });
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const pending = save.startEdit({ jobId, renderer: { relativePath: note, slug: 'Garden/Note' }, editedText: nextText });
      await pending.accepted;
      await pending.completion;
      break;
    } catch (error) {
      if (error?.code === 'lock-busy' && attempt + 1 < 60) {
        await new Promise((r) => setTimeout(r, 250));
        continue;
      }
      throw error;
    }
  }
} else if (cmd === 'job-state') {
  const job = await loadDurableJob(context, jobId);
  console.log(JSON.stringify({ state: job.state, failure: job.failure ?? null }));
} else {
  throw new Error(\`unknown cmd: \${cmd}\`);
}
EOF
(cd "$repo" && bun build "$scratch/node-job-src.mjs" --target=bun --outfile="$scratch/fixture/node-job.mjs" >/dev/null)
chmod 0644 "$scratch/fixture/node-job.mjs"
install -m 0644 "$repo/apps/owner-alpha/test/fake-github.js" "$scratch/fixture/fake-github.js"

# Git wrapper so publisher pushes to local fake-github at 127.0.0.1:48080 (zero outside network).
cat > "$scratch/fixture/git" <<'SHIM'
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
chmod 0755 "$scratch/fixture/git"

# Start isolated fake GitHub container (--network none; publisher shares its netns).
stage='start isolated fake-github container'
docker run -d --name "$forge_name" --pull never --init --network none --read-only --cap-drop ALL \
  --security-opt no-new-privileges --user 65531:65530 --memory 256m --memory-swap 256m --cpus 1 --pids-limit 128 \
  --tmpfs /tmp:rw,nosuid,nodev,exec,mode=1777,size=128m \
  -e HOME=/tmp -e FAKE_GITHUB_PORT=48080 \
  --mount "type=bind,src=$scratch/fixture,dst=/fixture,readonly" \
  --mount "type=bind,src=$bun_bin,dst=/opt/fixture-bun,readonly" \
  --entrypoint /usr/bin/bash "$cand_tag" -euc '
    git init -q -b main /tmp/src
    mkdir -p /tmp/src/{Garden,.cyberbaser} /tmp/forge/lab-owner
    printf "allow:\n  - Garden\n" > /tmp/src/publish.yml
    printf "site:\n  baseUrl: lab.example.test\n" > /tmp/src/.cyberbaser/site.yml
    printf "# Lab note\n\nSynthetic initial content.\n" > /tmp/src/Garden/Note.md
    git -C /tmp/src add .
    git -C /tmp/src -c user.name=Synthetic -c user.email=synthetic@example.invalid commit -qm "Initial synthetic commit"
    git clone --quiet --bare /tmp/src /tmp/forge/lab-owner/lab-notes.git
    git -C /tmp/forge/lab-owner/lab-notes.git remote remove origin
    exec /opt/fixture-bun /fixture/fake-github.js /tmp/forge
  ' >/dev/null
forge_started=1
for ((i=0;i<40;i++)); do
  docker exec "$forge_name" curl -fsS --max-time 2 http://127.0.0.1:48080/_control/report >/dev/null 2>&1 && break
  sleep 0.25
done
docker exec "$forge_name" curl -fsS --max-time 3 -H 'Content-Type: application/json' \
  -d '{"installations":"exact","repository":"lab-owner/lab-notes","polls":["ok"],"anonymousRead":false,"requireInstall":false}' \
  http://127.0.0.1:48080/_control/scenario >/dev/null
device_code=$(docker exec "$forge_name" curl -fsS --max-time 3 -H 'Accept: application/json' \
  -d 'client_id=Iv23liFAKEcyberbaser' http://127.0.0.1:48080/login/device/code | jq -er '.device_code')
app_tokens=$(docker exec "$forge_name" curl -fsS --max-time 3 -H 'Accept: application/json' \
  -d "client_id=Iv23liFAKEcyberbaser&device_code=${device_code}&grant_type=urn:ietf:params:oauth:grant-type:device_code" \
  http://127.0.0.1:48080/login/oauth/access_token)
pat_token=$(jq -er '.access_token' <<< "$app_tokens")
refresh_token=$(jq -er '.refresh_token' <<< "$app_tokens")
init_commit=$(docker exec "$forge_name" git -C /tmp/forge/lab-owner/lab-notes.git rev-parse refs/heads/main)
printf 'STEP fake-github ready head=%s\n' "${init_commit:0:12}"

# Provision synthetic TrueNAS layout (paths.tsv + better-auth).
stage='provision synthetic TrueNAS 4-role data layout'
helper initialize "$cand_tag" '
  while read -r rel uid gid mode; do
    [[ $rel == "#" ]] && continue
    [[ $rel == . ]] || mkdir -- "/lab/$rel"
    chmod "$mode" "/lab/$rel"; chown "$uid:$gid" "/lab/$rel"
  done < /paths
  install -d -m 0700 -o 65532 -g 65530 /lab/node/state/iroh
  install -d -m 0710 -o 65532 -g 65530 /lab/shared/workspace/owner-alpha{,/store}
  install -d -m 0770 -o 65532 -g 65530 /lab/shared/workspace/owner-alpha/store/jobs
' < /dev/null

publisher_hex=$(docker run --rm --name "${pod}-identity" --init --pull never --network none --read-only --cap-drop ALL \
  --user 65533:65530 --security-opt no-new-privileges --memory 128m --memory-swap 128m --cpus 1 --pids-limit 32 \
  --mount "type=bind,src=$data/publisher/state,dst=$state" \
  --mount "type=bind,src=$data/publisher/checkpoint,dst=$checkpoint" \
  --entrypoint /usr/bin/timeout "$cand_tag" -s KILL 15 "$program" publisher ring-site)
[[ $publisher_hex =~ ^[a-f0-9]{64}$ ]]

fixture provision "$publisher_hex" "$pat_token" "$refresh_token"

helper seed "$cand_tag" '
  install -m 0600 -o 65532 -g 65530 /fixture/config /lab/node/config/owner-alpha.json
  install -m 0600 -o 65532 -g 65530 /fixture/sites.json /lab/node/config/sites.json
  install -m 0600 -o 65532 -g 65530 /fixture/iroh /lab/node/state/iroh/iroh-node.json
  install -m 0400 -o 65532 -g 65530 /fixture/pins /lab/node/enrollment-pins.json
  install -d -m 0750 -o 0 -g 65530 /lab/publisher/enrollment
  install -m 0440 -o 0 -g 65530 /fixture/anchor /lab/publisher/enrollment/policy.json
  install -d -m 0700 -o 65533 -g 65530 /lab/publisher/state/forge
  install -m 0600 -o 65533 -g 65530 /fixture/forge-token /lab/publisher/state/forge/github-app.json
  install -d -m 0700 -o 0 -g 0 /lab/auth
  install -m 0440 -o 0 -g 65531 /fixture/anchor /lab/auth/policy.json
  install -d -m 0700 -o 65531 -g 65531 /lab/auth/state
  install -d -m 0500 -o 65531 -g 65531 /lab/auth/secrets
  install -m 0400 -o 65531 -g 65531 /fixture/{session,console.pk8} /lab/auth/secrets/
  install -d -m 0750 -o 65533 -g 65531 /lab/shared/auth-socket
  install -d -m 0750 -o 65531 -g 65529 /lab/auth/ingress
'

# Seed node's checkout and publisher's mirror from fake-github's initial commit.
docker run --rm --name "${pod}-seed-notes" --init --pull never --network "container:$forge_name" --read-only --cap-drop ALL \
  --user 65532:65530 --security-opt no-new-privileges --memory 64m --memory-swap 64m --cpus 1 --pids-limit 32 \
  --tmpfs /tmp:rw,nosuid,nodev,noexec,mode=1777,size=16m \
  --mount "type=bind,src=$data/shared/notes,dst=/notes" \
  --entrypoint /usr/bin/timeout "$cand_tag" -s KILL 15 /usr/bin/bash -euc '
    git -c protocol.http.allow=always clone -q "http://x-access-token:'"$pat_token"'@127.0.0.1:48080/git/lab-owner/lab-notes.git" /notes/notes
    git -C /notes/notes remote set-url origin https://github.com/lab-owner/lab-notes.git
    git -C /notes/notes config user.name Synthetic
    git -C /notes/notes config user.email synthetic@example.invalid
  '
docker run --rm --name "${pod}-seed-mirror" --init --pull never --network none --read-only --cap-drop ALL \
  --user 65533:65530 --security-opt no-new-privileges --memory 64m --memory-swap 64m --cpus 1 --pids-limit 32 \
  --mount "type=bind,src=$data/shared/notes,dst=/notes,readonly" \
  --mount "type=bind,src=$data/shared/mirror,dst=/mirror" \
  --entrypoint /usr/bin/timeout "$cand_tag" -s KILL 15 /usr/bin/bash -euc '
    umask 0027
    git init -q --bare -b main --template= /mirror/notes.git
    git -C /mirror/notes.git config gc.auto 0
    git -C /mirror/notes.git config cyberbaser.repository lab-owner/lab-notes
    git -C /mirror/notes.git -c safe.directory=/notes/notes/.git -c protocol.file.allow=always fetch -q --no-write-fetch-head --no-auto-maintenance /notes/notes main:main
  '

# Render compose files for old (7b42122) and candidate (HEAD) from real truenas/bundle.sh.
render_compose() {
  local img=$1 out=$2
  CYBERBASER_BOOTSTRAP=better-auth CYBERBASER_DATA=$data CYBERBASER_REACH=relay-only CYBERBASER_ENROLLMENT_RELAY='' \
    CYBERBASER_ENROLLMENT_TICKET=$(jq -r .ticket "$work/public") \
    CYBERBASER_AUTH_PUBLIC_KEY=$(jq -r .authPublicKey "$work/public") \
    CYBERBASER_AUTH_EPOCH=$(jq -r .authEpoch "$work/public") \
    bash "$here/truenas/bundle.sh" --render-compose "$img" > "$scratch/raw-$out.yaml"
  docker compose -f "$scratch/raw-$out.yaml" config --format json | jq \
    --arg forge "$forge_name" --arg gitshim "$scratch/fixture/git" --arg nodejob "$scratch/fixture/node-job.mjs" --arg bunbin "$bun_bin" '
    def ro($s; $t): {type:"bind", source:$s, target:$t, read_only:true, bind:{create_host_path:false}};
    del(.name,.networks,.services.publisher.networks)
    | .services.node.network_mode = "none"
    | .services.node.volumes += [ro($nodejob; "/fixture/node-job.mjs"), ro($bunbin; "/opt/fixture-bun")]
    | .services.publisher.network_mode = ("container:" + $forge)
    | .services.publisher.volumes += [ro($gitshim; "/usr/local/bin/git"), ro($bunbin; "/opt/fixture-bun")]
    | .services.auth.volumes += [ro($bunbin; "/opt/fixture-bun")]
    | .services[] |= (.restart = "unless-stopped")
  ' > "$scratch/$out.json"
}
render_compose "$old_id" old
render_compose "$cand_id" cand
fi # mode == all || setup

cid() { compose ps -aq "$1"; }
wait_sockets() {
  local deadline=$(( $(date +%s%3N) + 30000 ))
  while (( $(date +%s%3N) < deadline )); do
    local p n a r
    p=$(cid publisher); n=$(cid node); a=$(cid auth); r=$(cid config-reconciler)
    if [[ -n $p && -n $n && -n $a && -n $r ]] \
      && [[ $(docker inspect -f '{{.State.Running}}' "$p" 2>/dev/null) == true ]] \
      && [[ $(docker inspect -f '{{.State.Running}}' "$n" 2>/dev/null) == true ]] \
      && [[ $(docker inspect -f '{{.State.Running}}' "$a" 2>/dev/null) == true ]] \
      && [[ $(docker inspect -f '{{.State.Running}}' "$r" 2>/dev/null) == true ]] \
      && docker exec "$p" test -S /run/cyberbaser-publisher/publisher.sock 2>/dev/null \
      && docker exec "$p" test -S /run/cyberbaser-publisher/publisher.sock.owners 2>/dev/null \
      && docker exec "$p" test -S /run/cyberbaser-auth/publisher.sock 2>/dev/null \
      && docker exec "$a" test -S /run/cyberbaser-ingress/auth.sock 2>/dev/null \
      && docker exec "$n" test -S /run/cyberbaser/review.sock 2>/dev/null \
      && [[ $(docker exec --user 65532:65529 "$a" curl -sS --max-time 2 --unix-socket /run/cyberbaser-ingress/auth.sock -o /dev/null -w '%{http_code}' http://auth.example.test/login 2>/dev/null || true) == 200 ]]; then
      return 0
    fi
    sleep 0.15
  done
  return 1
}

# Rewrite ONLY the device number prefix (<dev>:<ino>:<ctimeNs> -> <dev+delta>:<ino>:<ctimeNs>)
# in every leftover socket ownership lock file, keeping real inode, ctimeNs and socket files intact.
bump_device_numbers() {
  local delta=$1
  helper devbump "$cand_tag" '
    delta=$1
    for lock in /lab/shared/publisher-sockets/publisher.sock.lock /lab/shared/auth-socket/publisher.sock.lock /lab/auth/ingress/auth.sock.lock; do
      [[ -f $lock ]] || { echo "MISSING lock $lock" >&2; exit 1; }
      line=$(cat "$lock")
      dev=${line%%:*}
      rest=${line#*:}
      newdev=$((dev + delta))
      printf "%s:%s\n" "$newdev" "$rest" > "$lock"
    done
  ' "$delta"
}

kill_all_sigkill() {
  local p n a r
  p=$(cid publisher); n=$(cid node); a=$(cid auth); r=$(cid config-reconciler)
  # Temporarily set restart=no ONLY while all 4 are powered off so we can simulate the
  # reboot disk renumbering while the machine is off; before bringing them back, we
  # restore restart=unless-stopped so recovery uses ONLY the containers own restart policy.
  docker update --restart=no "$p" "$n" "$a" "$r" >/dev/null
  docker kill --signal=SIGKILL "$p" "$n" "$a" "$r" >/dev/null
  docker wait "$p" "$n" "$a" "$r" >/dev/null || true
}

start_in_order() {
  local p n a r
  p=$(cid publisher); n=$(cid node); a=$(cid auth); r=$(cid config-reconciler)
  docker update --restart=unless-stopped "$p" "$n" "$a" "$r" >/dev/null
  local svc
  for svc in "$@"; do
    docker start "$(cid "$svc")" >/dev/null
    sleep 0.25
  done
}

check_single_publisher() {
  local p
  p=$(cid publisher)
  local procs
  procs=$(docker exec "$p" /opt/fixture-bun -e '
    import { readdirSync, readFileSync } from "node:fs";
    let count = 0;
    for (const name of readdirSync("/proc")) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const args = readFileSync(`/proc/${name}/cmdline`, "utf8").split("\0");
        if (args[0] === "/opt/cyberbaser/bin/cyberbaser" && args[1] === "service-publisher") count++;
      } catch {}
    }
    console.log(count);')
  [[ $procs == 1 ]] || { echo "Expected 1 publisher process, saw $procs" >&2; return 1; }
  local rc=0 out
  out=$(docker exec --user 65533:65530 "$p" timeout -s KILL 5 "$program" service-publisher 2>&1) || rc=$?
  [[ $rc -ne 0 ]] || { echo "Second publisher unexpectedly started!" >&2; return 1; }
  grep -Fq 'publisher-socket-in-use' <<< "$out" || { echo "Second publisher failed with unexpected message: $out" >&2; return 1; }
}

push_count() {
  docker exec "$forge_name" curl -fsS --max-time 3 http://127.0.0.1:48080/_control/report | jq -r '.pushes | length'
}

publish_approved_round() {
  local label=$1
  local n p before after staged commit
  n=$(cid node); p=$(cid publisher)
  before=$(push_count)
  staged=$(docker exec --user 65532:65530 "$n" /opt/fixture-bun /fixture/node-job.mjs stage-edit "OA-powercut-$label" "$label")
  commit=$(jq -er '.commit' <<< "$staged")
  fixture sign-commit "$pod" "$n" "$commit" > "$work/approval-$label.json"
  docker exec -i --user 65532:65530 "$n" /opt/fixture-bun /fixture/node-job.mjs attach-and-push "OA-powercut-$label" < "$work/approval-$label.json" | jq -e '.ok == true' >/dev/null
  after=$(push_count)
  [[ $((after - before)) == 1 ]] || { echo "Expected exactly 1 push in round $label, got $((after - before))" >&2; return 1; }
  local remote_head
  remote_head=$(docker exec "$forge_name" git -C /tmp/forge/lab-owner/lab-notes.git rev-parse refs/heads/main)
  [[ $remote_head == "$commit" ]] || { echo "Remote head mismatch in round $label" >&2; return 1; }
  printf '  publish %s OK (commit=%s total_pushes=%d)\n' "$label" "${commit:0:12}" "$after"
}

# ==============================================================================
# CHECK 0 + UPGRADE + SETUP
# ==============================================================================
if [[ $mode == offline ]]; then
  stage='offline-only setup: start HEAD, pin Site 1, certify passkey'
  active_file=$scratch/cand.json
  compose up -d >/dev/null
  wait_sockets
  docker exec --user 65533:65530 "$(cid publisher)" "$program" publisher enroll-arm >/dev/null
  fixture pin "$pod" "$(cid node)" "$(cid publisher)"
  fixture webauthn "$pod" "$(cid auth)" certify >/dev/null
fi

if [[ $mode == all || $mode == setup ]]; then
stage='check-0: reproduce real power-cut fault on 7b42122'
active_file=$scratch/old.json
compose up -d config-reconciler >/dev/null
sleep 0.6
compose up -d >/dev/null
wait_sockets
printf 'CHECK_0 old (7b42122) initial 4-role startup OK\n'
kill_all_sigkill
bump_device_numbers 14
start_in_order publisher auth node config-reconciler
sleep 2.5
old_pub_restarts=$(docker inspect -f '{{.RestartCount}}' "$(cid publisher)")
old_auth_restarts=$(docker inspect -f '{{.RestartCount}}' "$(cid auth)")
old_pub_logs=$(docker logs "$(cid publisher)" 2>&1 | tail -n 10)
old_auth_logs=$(docker logs "$(cid auth)" 2>&1 | tail -n 10)
printf 'CHECK_0 old (7b42122) after SIGKILL + device +14: publisher_restarts=%s auth_restarts=%s\n' "$old_pub_restarts" "$old_auth_restarts"
[[ $old_pub_restarts -gt 0 && $old_auth_restarts -gt 0 ]] || { echo "Old 7b42122 did not fail as expected!" >&2; exit 1; }
grep -Fq 'publisher-socket-in-use' <<< "$old_pub_logs"
grep -Fq 'Private authentication service refused to start.' <<< "$old_auth_logs"
printf 'CHECK_0 PASS: 7b42122 reproduced exact restart loop (publisher-socket-in-use on both publisher and auth)\n'

# ==============================================================================
# UPGRADE: Switch same data directory from 7b42122 -> HEAD (with broken sockets still present!)
# ==============================================================================
stage='upgrade 7b42122 -> HEAD over renumbered leftover sockets'
t_switch=$(date +%s%3N)
compose down --timeout 2 >/dev/null
active_file=$scratch/cand.json
compose up -d >/dev/null
wait_sockets
switch_ms=$(( $(date +%s%3N) - t_switch ))
printf 'UPGRADE_OK 7b42122 -> HEAD recovered renumbered leftover sockets automatically in %dms\n' "$switch_ms"

# Arm and pin Site 1 ring via real host-confirmed enrollment, then certify a real WebAuthn passkey.
stage='pin Site 1 ring and certify virtual WebAuthn passkey'
docker exec --user 65533:65530 "$(cid publisher)" "$program" publisher enroll-arm >/dev/null
fixture pin "$pod" "$(cid node)" "$(cid publisher)"
fixture webauthn "$pod" "$(cid auth)" certify
printf 'SETUP_OK Site 1 pinned + virtual UV passkey certified and signed in over /run/cyberbaser-ingress/auth.sock\n'

# ==============================================================================
# 5 POWER-CUT ROUNDS ON CANDIDATE (HEAD)
# ==============================================================================
if [[ $mode == setup ]]; then
  printf 'cand_tag=%q\nold_tag=%q\nscratch=%q\npod=%q\nforge_name=%q\n' \
    "$cand_tag" "$old_tag" "$scratch" "$pod" "$forge_name" > "$env_file"
  keep_state_on_exit=1
  exit 0
fi
fi # mode == all || setup
run_round() {
  local num=$1 delta=$2 mode=$3
  shift 3
  local order=("$@")
  stage="round-$num ($mode, order=${order[*]})"
  local pre_pushes cut_commit cut_job
  if [[ $mode == cut-during-publish ]]; then
    pre_pushes=$(push_count)
    cut_job="OA-powercut-r${num}"
    local staged
    staged=$(docker exec --user 65532:65530 "$(cid node)" /opt/fixture-bun /fixture/node-job.mjs stage-edit "$cut_job" "r${num}-cut")
    cut_commit=$(jq -er '.commit' <<< "$staged")
    fixture sign-commit "$pod" "$(cid node)" "$cut_commit" > "$work/approval-r${num}.json"
    # Fire attach-and-push asynchronously, wait until durable 'pushing' state is written, then SIGKILL all 4 roles mid-push!
    : > "$work/cut-push.out"
    docker exec -i --user 65532:65530 "$(cid node)" /opt/fixture-bun /fixture/node-job.mjs attach-and-push "$cut_job" cut < "$work/approval-r${num}.json" > "$work/cut-push.out" 2>&1 &
    local push_pid=$!
    for ((w=0;w<100;w++)); do
      grep -Fq 'PUSHING' "$work/cut-push.out" && break
      sleep 0.02
    done
    kill_all_sigkill
    wait "$push_pid" 2>/dev/null || true
  elif [[ $mode == cut-after-index-lock || $mode == cut-before-commit-written || $mode == cut-after-commit-written ]]; then
    pre_pushes=$(push_count)
    cut_job="OA-powercut-r${num}"
    local cut_kind=${mode#cut-}
    # Run the real save pipeline inside node up to the exact commit cut point,
    # where the helper creates the real Git .lock file(s) and terminates via SIGKILL.
    docker exec --user 65532:65530 "$(cid node)" /opt/fixture-bun /fixture/node-job.mjs stage-commit-cut "$cut_job" "r${num}-${cut_kind}" "$cut_kind" >/dev/null 2>&1 || true
    kill_all_sigkill
  elif [[ $mode == cut-during-state-write ]]; then
    # Start a real auth SQLite write and drop a stale Git HEAD.lock in notes.git, then SIGKILL!
    docker exec --user 65532:65529 "$(cid auth)" curl -sS --max-time 3 --unix-socket /run/cyberbaser-ingress/auth.sock http://auth.example.test/browser >/dev/null 2>&1 &
    local auth_pid=$!
    sleep 0.02
    kill_all_sigkill
    wait "$auth_pid" 2>/dev/null || true
    helper inject-lock "$cand_tag" '
      install -m 0600 -o 65533 -g 65530 /dev/null /lab/shared/mirror/notes.git/HEAD.lock
      install -m 0600 -o 65533 -g 65530 /dev/null /lab/shared/mirror/notes.git/refs/heads/main.lock
    '
  else
    kill_all_sigkill
  fi

  bump_device_numbers "$delta"
  local t_start
  t_start=$(date +%s%3N)
  start_in_order "${order[@]}"
  wait_sockets
  local rec_ms=$(( $(date +%s%3N) - t_start ))

  # Verify SQLite integrity.
  docker exec --user 65531:65531 "$(cid auth)" /opt/fixture-bun -e '
    import { Database } from "bun:sqlite";
    const db = new Database("/var/lib/cyberbaser-auth/accounts.sqlite", { readwrite: true });
    if (db.query("PRAGMA quick_check").get().quick_check !== "ok") process.exit(1);
    db.close();'

  # Verify sign-in page 200 + real Chromium virtual UV passkey sign-in.
  fixture webauthn "$pod" "$(cid auth)" signin >/dev/null

  # Verify approved publish (either settling the mid-publish cut or publishing a fresh change).
  if [[ $mode == cut-during-publish ]]; then
    # Wait for node's recoverJobs() to settle the cut job to completed OR park it safely in awaiting-approval!
    local settled=0 jjson="" jstate=""
    for ((w=0;w<50;w++)); do
      jjson=$(docker exec --user 65532:65530 "$(cid node)" cat "/opt/cyberbaser/.workspace/owner-alpha/store/jobs/$cut_job/state.json" 2>/dev/null || true)
      jstate=$(jq -r '.state // empty' <<< "$jjson" 2>/dev/null || true)
      if [[ $jstate == completed || $jstate == awaiting-approval || $jstate == manual-intervention || $jstate == failed ]]; then settled=1; break; fi
      sleep 0.5
    done
    printf '  cut-during-publish post-reboot state=%s\n' "${jstate:-unknown}"
    [[ $settled == 1 && ($jstate == completed || $jstate == awaiting-approval) ]] || { echo "Round $num cut job settled unexpectedly: $jjson" >&2; exit 1; }
    if [[ $jstate == awaiting-approval ]]; then
      # Cut hit after approval challenge was consumed (or before push): verify 0 pushes happened, then re-approve once.
      [[ $(push_count) == "$pre_pushes" ]] || { echo "Round $num parked awaiting-approval but push count changed!" >&2; exit 1; }
      fixture sign-commit "$pod" "$(cid node)" "$cut_commit" > "$work/approval-r${num}-retry.json"
      docker exec -i --user 65532:65530 "$(cid node)" /opt/fixture-bun /fixture/node-job.mjs attach-and-push "$cut_job" < "$work/approval-r${num}-retry.json" | jq -e '.ok == true' >/dev/null
    fi
    local post_pushes
    post_pushes=$(push_count)
    [[ $((post_pushes - pre_pushes)) == 1 ]] || { echo "Round $num cut-during-publish expected +1 push, got $((post_pushes - pre_pushes))" >&2; exit 1; }
    local remote_head
    remote_head=$(docker exec "$forge_name" git -C /tmp/forge/lab-owner/lab-notes.git rev-parse refs/heads/main)
    [[ $remote_head == "$cut_commit" ]] || { echo "Round $num remote head mismatch after cut recovery" >&2; exit 1; }
    printf '  cut-during-publish settled (initial_recovery=%s) with EXACTLY 1 push (commit=%s total_pushes=%d)\n' "$jstate" "${cut_commit:0:12}" "$post_pushes"
  elif [[ $mode == cut-after-index-lock || $mode == cut-before-commit-written || $mode == cut-after-commit-written ]]; then
    # Verify node cleared stale checkout .lock files and recovered `committing` -> `awaiting-approval`.
    local settled=0 jjson="" jstate=""
    for ((w=0;w<50;w++)); do
      jjson=$(docker exec --user 65532:65530 "$(cid node)" cat "/opt/cyberbaser/.workspace/owner-alpha/store/jobs/$cut_job/state.json" 2>/dev/null || true)
      jstate=$(jq -r '.state // empty' <<< "$jjson" 2>/dev/null || true)
      if [[ $jstate == awaiting-approval || $jstate == manual-intervention || $jstate == failed ]]; then settled=1; break; fi
      sleep 0.25
    done
    [[ $settled == 1 && $jstate == awaiting-approval ]] || { echo "Round $num ($mode) expected awaiting-approval, got: $jjson" >&2; exit 1; }
    docker exec --user 65532:65530 "$(cid node)" bash -euc '
      for f in index.lock HEAD.lock config.lock packed-refs.lock refs/heads/main.lock; do
        test ! -e "/var/lib/cyberbaser-shared/notes/notes/.git/$f"
      done'
    [[ $(push_count) == "$pre_pushes" ]] || { echo "Round $num ($mode) pushed before owner approval!" >&2; exit 1; }
    local recovered_commit
    recovered_commit=$(docker exec --user 65532:65530 "$(cid node)" cat "/opt/cyberbaser/.workspace/owner-alpha/store/jobs/$cut_job/effects/committed.json" | jq -er '.result.commit')
    fixture sign-commit "$pod" "$(cid node)" "$recovered_commit" > "$work/approval-r${num}.json"
    docker exec -i --user 65532:65530 "$(cid node)" /opt/fixture-bun /fixture/node-job.mjs attach-and-push "$cut_job" < "$work/approval-r${num}.json" | jq -e '.ok == true' >/dev/null
    local post_pushes
    post_pushes=$(push_count)
    [[ $((post_pushes - pre_pushes)) == 1 ]] || { echo "Round $num ($mode) expected +1 push, got $((post_pushes - pre_pushes))" >&2; exit 1; }
    local remote_head
    remote_head=$(docker exec "$forge_name" git -C /tmp/forge/lab-owner/lab-notes.git rev-parse refs/heads/main)
    [[ $remote_head == "$recovered_commit" ]] || { echo "Round $num ($mode) remote head mismatch" >&2; exit 1; }
    printf '  %s recovered to awaiting-approval and published EXACTLY 1 push (commit=%s total_pushes=%d)\n' "$mode" "${recovered_commit:0:12}" "$post_pushes"
  else
    publish_approved_round "r${num}"
  fi

  # Verify single-publisher exclusivity.
  check_single_publisher
  printf 'ROUND_%d PASS (%s, order=%s, dev+%d, recovered=%dms)\n' "$num" "$mode" "${order[*]}" "$delta" "$rec_ms"
}

if [[ $mode == all || $mode == rounds12 ]]; then
  run_round 1 14 normal                 auth node publisher config-reconciler
  run_round 2 28 normal                 node config-reconciler auth publisher
  if [[ $mode == rounds12 ]]; then keep_state_on_exit=1; exit 0; fi
fi

if [[ $mode == all || $mode == rounds34 ]]; then
  run_round 3 42 cut-during-publish     publisher auth node config-reconciler
  run_round 4 56 cut-during-state-write config-reconciler publisher node auth
  if [[ $mode == rounds34 ]]; then keep_state_on_exit=1; exit 0; fi
fi

if [[ $mode == all || $mode == commitcuts ]]; then
  run_round 6 84  cut-after-index-lock      node auth publisher config-reconciler
  run_round 7 98  cut-before-commit-written auth publisher node config-reconciler
  run_round 8 112 cut-after-commit-written  publisher config-reconciler auth node
  if [[ $mode == commitcuts ]]; then keep_state_on_exit=1; exit 0; fi
fi

if [[ $mode == all || $mode == round5clock ]]; then
  run_round 5 70 normal auth publisher config-reconciler node

  # ============================================================================
  # CHECK 8: Clock behind at boot recovers automatically via restart policy
  # ============================================================================
  stage='check-8: publisher clock-behind automatic recovery via restart: unless-stopped'
  kill_all_sigkill
  # Set admin-clock.json.at 3500 ms ahead with its real synthetic HMAC so the
  # container's real wall clock starts behind admin-clock.json, then start all 4
  # roles using only restart: unless-stopped and wait for self-recovery.
  docker run --rm --name "${pod}-clock-ahead" --init --pull never --network none --read-only --cap-drop ALL \
    --user 65533:65530 --security-opt no-new-privileges --memory 128m --memory-swap 128m --cpus 1 --pids-limit 32 \
    --mount "type=bind,src=$data/publisher/state,dst=$state,readonly" \
    --mount "type=bind,src=$data/publisher/checkpoint,dst=$checkpoint" \
    --mount "type=bind,src=$bun_bin,dst=/opt/fixture-bun,readonly" \
    --entrypoint /opt/fixture-bun "$cand_tag" -e '
      import { createHmac } from "node:crypto";
      import { readFileSync, writeFileSync } from "node:fs";
      const key = JSON.parse(readFileSync("/var/lib/cyberbaser-publisher/owners/publisher-key.json", "utf8"));
      const seed = Buffer.from(key.seed, "base64url");
      const clockPath = "/var/lib/cyberbaser-publisher-checkpoint/admin-clock.json";
      const cur = JSON.parse(readFileSync(clockPath, "utf8"));
      const data = { at: Date.now() + 3500, epoch: cur.data.epoch };
      const canonical = JSON.stringify({ at: data.at, epoch: data.epoch });
      const mac = createHmac("sha256", seed).update(`admin-enrollment/v1/clock\n${canonical}`).digest("hex");
      writeFileSync(clockPath, JSON.stringify({ data, mac }) + "\n", { mode: 0o600 });
    '
  clock_restarts_before=$(docker inspect -f '{{.RestartCount}}' "$(cid publisher)")
  t_clock=$(date +%s%3N)
  start_in_order publisher auth node config-reconciler
  sleep 1.2
  clock_restarts_during=$(docker inspect -f '{{.RestartCount}}' "$(cid publisher)")
  [[ $clock_restarts_during -gt $clock_restarts_before ]] || { echo "Expected publisher to refuse while clock behind (before=$clock_restarts_before during=$clock_restarts_during)" >&2; exit 1; }
  wait_sockets
  clock_ms=$(( $(date +%s%3N) - t_clock ))
  fixture webauthn "$pod" "$(cid auth)" signin >/dev/null
  publish_approved_round "after-clock-catchup"
  check_single_publisher
  printf 'CHECK_8 PASS: publisher refused while clock behind (restarts +%d) and recovered automatically via restart: unless-stopped in %dms\n' "$((clock_restarts_during - clock_restarts_before))" "$clock_ms"
  if [[ $mode == round5clock ]]; then keep_state_on_exit=1; exit 0; fi
fi

if [[ $mode == all || $mode == final ]]; then
# ==============================================================================
# CHECK 6: Downgrade compatibility (HEAD -> 7b42122 on same data directory)
# ==============================================================================
stage='check-6: downgrade HEAD -> 7b42122 on same data directory'
t_down=$(date +%s%3N)
compose down --timeout 2 >/dev/null
active_file=$scratch/old.json
compose up -d >/dev/null
wait_sockets
down_ms=$(( $(date +%s%3N) - t_down ))
fixture webauthn "$pod" "$(cid auth)" signin >/dev/null
publish_approved_round "downgrade-7b42122"
printf 'CHECK_6 PASS: 7b42122 read all data written by HEAD (passkey sign-in + publish OK, switch=%dms)\n' "$down_ms"
fi

# ==============================================================================
# CHECK 7: Missing network at boot (forge down while roles boot -> recovers when forge returns)
# ==============================================================================
stage='check-7: missing network at boot on HEAD'
compose down --timeout 2 >/dev/null
active_file=$scratch/cand.json
# Stop fake-github process inside forge container temporarily (keep netns alive).
docker pause "$forge_name" >/dev/null
t_offline=$(date +%s%3N)
compose up -d >/dev/null
wait_sockets
offline_ms=$(( $(date +%s%3N) - t_offline ))
# Auth sign-in still works even while upstream forge is unreachable!
fixture webauthn "$pod" "$(cid auth)" signin >/dev/null
docker unpause "$forge_name" >/dev/null
publish_approved_round "after-offline-boot"
printf 'CHECK_7 PASS: all 4 roles booted cleanly with unreachable upstream forge in %dms and published once forge returned\n' "$offline_ms"

printf 'ALL_POWERCUT_CHECKS_PASSED\n'
