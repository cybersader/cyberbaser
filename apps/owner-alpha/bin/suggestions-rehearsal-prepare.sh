#!/usr/bin/env bash
# Explicit, network-using preparation. The rehearsal itself never installs.
set -euo pipefail
umask 077
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
for program in bun git node npm rsync flock sha256sum; do
  command -v "$program" >/dev/null || { printf 'Install %s, then rerun preparation.\n' "$program" >&2; exit 1; }
done
# Frozen manifests only; no lockfile generation or updates.
# Install the lockfile-backed internal packages imported by owner-alpha and
# account-free-intake in scripts/check.sh order before the two apps.
for dir in \
  packages/ofm packages/publish packages/trust packages/projection \
  packages/proposal packages/forgejo-intake packages/proposal-queue \
  packages/proposal-review packages/account-free-intake \
  apps/account-free-intake apps/owner-alpha; do
  bun install --cwd "$ROOT/$dir" --frozen-lockfile --ignore-scripts
done
mkdir -p "$ROOT/.workspace"
printf 'Preparing pinned Quartz renderer and npm dependencies (internet required).\n'
bash "$ROOT/renderers/quartz-cyberbase/setup.sh" "$ROOT/.workspace/suggestions-rehearsal-renderer"
printf 'Preparation complete. Run: bun run --cwd docs try:suggestions\n'
