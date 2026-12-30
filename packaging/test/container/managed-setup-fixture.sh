#!/bin/bash
# Only for the networkless Fedora managed-setup regression. Synthetic content,
# fake GitHub on loopback, no device, and no remote Git destination.
set -Eeuo pipefail
trap 'printf "fixture-install-line=%s\n" "$LINENO"' ERR
PROGRAM=/test/cyberbaser
ORIGIN=http://127.0.0.1:48080
HOSTED=/srv/gh/cybersader/cyberbase.git
for _ in $(seq 1 80); do
  case "$(systemctl is-system-running 2>/dev/null || true)" in running|degraded) break;; esac
  sleep .25
done
mkdir -p /srv/work /srv/gh/cybersader
printf '# Fixture notes\n' > /srv/work/index.md
printf 'allow:\n  - index.md\n' > /srv/work/publish.yml
git -C /srv/work init -qb main
git -C /srv/work add .
git -C /srv/work -c user.name=Fixture -c user.email=fixture@example.invalid commit -qm fixture
git clone -q --bare /srv/work "$HOSTED"

systemd-run --quiet --unit=fixture-github -p WorkingDirectory=/srv -E FAKE_GITHUB_PORT=48080 \
  -E BUN_BE_BUN=1 -E HOME=/srv -E PATH=/usr/bin:/bin "$PROGRAM" /test/fake-github.mjs /srv/gh
for _ in $(seq 1 80); do
  curl -fs -o /dev/null "$ORIGIN/_control/report" && break
  sleep .25
done
curl -fs -X POST -H 'Content-Type: application/json' \
  -d '{"polls":["authorization_pending","ok"],"installations":"exact","anonymousRead":false}' "$ORIGIN/_control/scenario" >/dev/null

# The existing container fixtures rewrite Git transport only. Do not add any
# Chromium exception: the device-code stand-in completes the OAuth poll locally.
cat > /usr/local/bin/git <<'SHIM'
#!/bin/bash
args=("$@"); i=0
while [ "$i" -lt "${#args[@]}" ]; do
  case "${args[$i]}" in --git-dir|-C|-c) i=$((i+2));; --no-pager|--no-replace-objects|--*=*) i=$((i+1));; *) break;; esac
done
case "${args[$i]:-}" in ls-remote|push|fetch)
  exec /usr/bin/git "${args[@]:0:$i}" -c protocol.http.allow=always \
    -c url.http://127.0.0.1:48080/git/.insteadOf=https://github.com/ "${args[@]:$i}";;
esac
exec /usr/bin/git "$@"
SHIM
chmod 0755 /usr/local/bin/git
status=0
"$PROGRAM" install --yes --managed-setup --quartz-seed /test/quartz-seed.tar.zst \
  --github-client-id Iv23liFAKEcyberbaser --github-origin "$ORIGIN" \
  --iroh-relay none --site private --port 4317 >/dev/null 2>/tmp/install-error || status=$?
if [ "$status" -ne 0 ]; then
  # Static diagnostics only; the installer may produce enrollment material.
  if grep -qF 'Renderer preflight failed' /tmp/install-error; then
    printf 'fixture-install-reason=Renderer preflight failed\n'
    abi=$(/test/render-offline --landlock-abi 2>/dev/null) || true
    [[ "$abi" =~ ^[0-9]+$ ]] && printf 'fixture-install-reason=container ABI %s\n' "$abi"
    journalctl --no-pager -o cat --grep 'status=[0-9]+/|Failed at step|Failed to set up' > /tmp/preflight-journal || true
    for reason in 'Permission denied' 'Operation not permitted' 'Failed to connect to bus' 'Failed at step NAMESPACE' \
      'status=226/NAMESPACE' 'Failed to start transient service' 'Failed at step EXEC' 'status=203/EXEC' \
      'status=125' 'status=216/GROUP' 'status=217/USER' 'status=233/RUNTIME_DIRECTORY' \
      'Could not enforce renderer Landlock isolation' 'Could not enforce renderer seccomp isolation' \
      'Could not verify renderer process tree cleanup'; do
      if grep -qiF "$reason" /tmp/install-error /tmp/preflight-journal; then printf 'fixture-install-reason=%s\n' "$reason"; fi
    done
    rm /tmp/preflight-journal
  fi
fi
rm /tmp/install-error
[ "$status" -eq 0 ] || exit "$status"

# The installed launcher must still refuse symlinks under the systemd profile
# where openat2 is unavailable. Compare identical calls through a real parent
# and through its symlink so a generic startup failure cannot pass.
check_root=$(mktemp -d /var/tmp/cb-path-check.XXXXXX)
chmod 0755 "$check_root"
mkdir -p "$check_root/owned/work" "$check_root/owned/output"
chown -R cyberbaser:cyberbaser-share "$check_root/owned"
ln -s owned "$check_root/alias"
check_path() {
  systemd-run --quiet --wait --pipe --collect -p RuntimeMaxSec=5s -p User=cyberbaser \
    -p Group=cyberbaser-share -p NoNewPrivileges=yes -p RestrictSUIDSGID=yes -- \
    /opt/cyberbaser/libexec/render-offline "$1" "$check_root/owned/output" -- /usr/bin/true >/dev/null 2>&1
}
check_path "$check_root/owned/work"
refusal=0
check_path "$check_root/alias/work" || refusal=$?
[ "$refusal" -eq 125 ]
