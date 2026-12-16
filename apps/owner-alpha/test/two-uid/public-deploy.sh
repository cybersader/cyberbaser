#!/bin/sh
# The public deploy with the real two-account layout: the node and the
# publisher run under two different uids that share one group, as an
# installed setup does. Runs inside a private user, mount and network
# namespace with several mapped uids (unshare --map-auto), so the host is
# not changed and everything lives on a tmpfs that disappears afterwards.
#
#   public-deploy.sh <repo-root> <bun> <launcher-source>
# Prints one JSON line per step; exit status is the test's.
set -eu
if [ "${CYBERBASER_TWO_UID:-}" != 1 ]; then
  export CYBERBASER_TWO_UID=1
  exec unshare --user --map-auto --map-root-user --mount --net -- sh "$0" "$@"
fi
umask 022
repo="$1"; bun="$2"; launcher_source="$3"
NODE=1001; PUBLISHER=1002; GROUP=1003
mount -t tmpfs -o mode=0755 tmpfs /opt
mount -t tmpfs -o mode=0755 tmpfs /mnt
mkdir -p /opt/cyberbaser/apps /opt/bun
# A readable copy of the code (the checkout itself is private to its owner).
cp -r "$repo/apps/owner-alpha" "$repo/apps/account-free-intake" /opt/cyberbaser/apps/
cp -r "$repo/packages" /opt/cyberbaser/
chmod -R a+rX /opt/cyberbaser
cp "$bun" /opt/bun/bun && chmod 0755 /opt/bun/bun
ip link set lo up 2>/dev/null || true
# The installed launcher location the publisher uses (mandatory read confinement for public builds).
mkdir -p /opt/cyberbaser/libexec
cc -std=c11 -O2 -Wall -Wextra -Werror "$launcher_source" -o /opt/cyberbaser/libexec/render-offline && chmod 0755 /opt/cyberbaser/libexec/render-offline

# Installed packages link to the checkout by absolute path: show the copy there.
mount -t tmpfs -o mode=0755 tmpfs /home
mkdir -p "$repo"
mount --bind /opt/cyberbaser "$repo"
# As installed: the job store lives under the application root, in the
# shared .workspace mount, beside other sites' job records.
git init -q /opt/cyberbaser
printf '.workspace/\n' > /opt/cyberbaser/.gitignore
install -d -o $NODE -g $GROUP -m 0750 /opt/cyberbaser/.workspace
other=/opt/cyberbaser/.workspace/sites/other/owner-alpha/store/jobs/OA-other/effects
install -d -o $NODE -g $GROUP -m 0750 /opt/cyberbaser/.workspace/sites /opt/cyberbaser/.workspace/sites/other \
  /opt/cyberbaser/.workspace/sites/other/owner-alpha /opt/cyberbaser/.workspace/sites/other/owner-alpha/store \
  /opt/cyberbaser/.workspace/sites/other/owner-alpha/store/jobs /opt/cyberbaser/.workspace/sites/other/owner-alpha/store/jobs/OA-other "$other"
printf '{"removed":"OTHER SITE PRIVATE TEXT"}' > "$other/committed.json"
chown $NODE:$GROUP "$other/committed.json"; chmod 0640 "$other/committed.json"
install -d -o $NODE -g $GROUP -m 0750 /mnt/vault
# The node's home and the publisher's home.
install -d -o $NODE -g $GROUP -m 0750 /mnt/project
install -d -o $NODE -g $NODE -m 0700 /mnt/node-home
install -d -o $PUBLISHER -g $PUBLISHER -m 0700 /mnt/publisher
install -d -o $PUBLISHER -g $PUBLISHER -m 0700 /mnt/publisher-home
install -d -o 0 -g $GROUP -m 0770 /mnt/shared
cd /
# The services run with a group-friendly umask, as installed.
umask 007
step="/opt/cyberbaser/apps/owner-alpha/test/two-uid/public-deploy-step.js"
as() { uid="$1"; home="$2"; shift 2; setpriv --reuid="$uid" --regid="$GROUP" --clear-groups --inh-caps=-all \
  env -i PATH=/usr/bin:/bin HOME="$home" CYBERBASER_SHARED_STORE=group \
  GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=safe.directory GIT_CONFIG_VALUE_0='*' "$@"; }

as $PUBLISHER /mnt/publisher-home /opt/bun/bun "$step" mirror
as $NODE /mnt/node-home /opt/bun/bun "$step" node-job
as $PUBLISHER /mnt/publisher-home /opt/bun/bun "$step" publisher-push
as $NODE /mnt/node-home /opt/bun/bun "$step" node-complete
as $PUBLISHER /mnt/publisher-home /opt/bun/bun "$step" publisher-deploy
as $NODE /mnt/node-home /opt/bun/bun "$step" node-probe
