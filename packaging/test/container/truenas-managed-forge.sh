#!/bin/bash
# Networkless synthetic forge for the managed-setup TrueNAS lab only.
set -euo pipefail
umask 077
mkdir -p /tmp/forge/lab-owner /tmp/src/Garden
printf '# Fixture note\n' > /tmp/src/Garden/Note.md
printf 'allow:\n  - Garden\n' > /tmp/src/publish.yml
git init -qb main /tmp/src
git -C /tmp/src add .
git -C /tmp/src -c user.name=Fixture -c user.email=fixture@example.invalid commit -qm fixture
git clone -q --bare /tmp/src /tmp/forge/lab-owner/lab-notes.git
bun /fixture/forge-relay.mjs to-tcp &
exec bun /fixture/fake-github.mjs /tmp/forge
