#!/usr/bin/env bash
# Spike #5, throwaway: imports the full fixture sources as one user of a throwaway Immich and the curated copies as
# another, then compares what the server holds. Fixtures only. Never point this at a real server.
#
#   upload-roundtrip.sh <work dir> <full user> <curated user> [extra immich-go flags...]
#
# The work dir holds bin/immich-go, fixtures/ (pnpm fixtures), and immich/keys/<user>.key with an API key per user
# (IMMICH_KEYS names another folder of keys, IMMICH_URL another server).
set -euo pipefail

work=$1 full=$2 curated=$3
shift 3
here=$(cd "$(dirname "$0")" && pwd)
url=${IMMICH_URL:-http://127.0.0.1:32283}
out=$work/up-$full
keys=${IMMICH_KEYS:-$work/immich/keys}
mkdir -p "$out"

node "$here/make-curated.ts" "$work/fixtures" "$work/curated" >"$out/removed.json"

upload() {
  local user=$1 dir=$2 name=$3 kind=$4
  shift 4
  local status=0
  TZ=UTC "$work/bin/immich-go" upload "$kind" --server="$url" --api-key="$(cat "$keys/$user.key")" \
    --no-ui "$@" --log-file="$out/$user-$name.log" "$dir/$name" </dev/null >"$out/$user-$name.out" 2>&1 || status=$?
  echo "$user $name: exit $status, $(grep -c ' ERR ' "$out/$user-$name.log" || true) error lines," \
    "$(grep -E 'uploaded successfully' "$out/$user-$name.out" | tr -s ' ' | cut -d: -f2 | cut -d'(' -f1 || true) uploaded"
}

for pair in "$full:$work/fixtures" "$curated:$work/curated"; do
  user=${pair%%:*} dir=${pair#*:}
  upload "$user" "$dir" takeout-1 from-google-photos --include-unmatched --include-trashed "$@"
  upload "$user" "$dir" takeout-2 from-google-photos --include-unmatched --include-trashed "$@"
  upload "$user" "$dir" icloud from-icloud --concurrent-tasks=1 "$@"
  upload "$user" "$dir" folder from-folder "$@"
done

# Immich reads each file's own metadata in background jobs; wait until they are done before looking.
admin=$(cat "$keys/admin.key")
for _ in $(seq 1 60); do
  sleep 3
  # Immich 4 lists queues; Immich 3 calls them jobs.
  busy=$(curl -s -H "x-api-key: $admin" "$url/api/queues" | jq '[.[] | .statistics | (.active + .waiting + .delayed + .paused)] | add' 2>/dev/null) ||
    busy=$(curl -s -H "x-api-key: $admin" "$url/api/jobs" | jq '[.[] | .jobCounts | (.active + .waiting + .delayed + .paused)] | add')
  [ "$busy" = 0 ] && break
done
echo "queues busy: $busy"

for user in "$full" "$curated"; do
  IMMICH_URL=$url IMMICH_KEY_FILE=$keys/$user.key node "$here/immich-dump.ts" >"$out/dump-$user.json"
done
node "$here/immich-compare.ts" "$work/fixtures" "$out/dump-$full.json" "$out/dump-$curated.json" "$out/removed.json"
