#!/bin/bash
# Run by collect.ts in the container of BtbN's builds, with the checkout of their scripts in /src. Packs what one of
# their scripts ($1) downloads for the build in $BUILD into /out. Packs nothing if that build doesn't use the script.
set -eo pipefail
cd /src
# shellcheck disable=SC2086
source util/vars.sh $BUILD
source util/dl_functions.sh
SELF=$1
source "$1"
ffbuild_enabled || exit 0
commands=$(ffbuild_dockerdl)
[ -n "$commands" ] || exit 0

name=$(basename "$1" .sh)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/source"
cd "$work/source"
if ! HOME=$work bash -eo pipefail -O dotglob -c "$commands" >"$work/log" 2>&1; then
  tail -n 30 "$work/log"
  echo "Could not download the source code for $1"
  # Makes xargs stop.
  exit 255
fi
tar --exclude=.git -I 'xz -T2 -3' -cf "/out/$name.tar.xz" .
echo "$name.tar.xz"
