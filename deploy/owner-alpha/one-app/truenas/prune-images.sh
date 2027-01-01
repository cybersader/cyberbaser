#!/bin/bash
# Keep the two newest saved server images under one always-on folder.
# Only image.tar files are removed; records, configs and checksums stay, and an
# older image can be rebuilt from the commit named in its build.txt.
set -Eeuo pipefail
[[ $# == 1 && $1 == /* && $1 == */.workspace/always-on && -d $1 && ! -L $1 ]] || { printf 'Pass one .workspace/always-on folder.\n' >&2; exit 2; }
mapfile -d '' -t images < <(find -P "$1" -xdev -mindepth 2 -maxdepth 3 -type f \
  \( -path "$1/release-*/image.tar" -o -path "$1/release-*/bundle/image.tar" \) -printf '%T@ %p\0' | sort -zrn)
for entry in "${images[@]:2}"; do
  rm -- "${entry#* }"
  printf 'Removed old image %s\n' "${entry#* }" >&2
done
