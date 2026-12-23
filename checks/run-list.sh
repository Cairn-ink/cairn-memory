#!/usr/bin/env bash
# run-list.sh <source folder> <list> <part> <parts>: runs every listed test file by itself, says how each one ended, and shows the logs of the red ones.
set -u; src=$1; list=$(cd "$(dirname "$2")" && pwd)/$(basename "$2"); part=$3; parts=$4; logs=$RUNNER_TEMP/logs; mkdir -p "$logs"; cd "$src" || exit 9
n=0; ran=0; red=()
while read -r runner file; do
  n=$((n+1)); [ $((n % parts)) -eq $((part % parts)) ] || continue
  case $runner in
    node) c=(node --test "$file");;
    client) c=(node integrations/client/testing/run.mjs "$file");;
    iso) c=(node integrations/client/testing/run.mjs --isolated-host "$file");;
    obs) c=(node integrations/client/testing/run.mjs --isolated-host --import ./integrations/client/test/fixtures/local-host-observer.mjs "$file");;
    setup) c=(node tools/testing/run.mjs "$file");;
    mcp) c=(bash -c 'cd adapters/mcp && exec node ../../tools/testing/run.mjs "test/$(basename "$1")"' run "$file");;
    core) c=(bash -c 'cd packages/core && exec node --test "test/$(basename "$1")"' run "$file");;
    wire) c=(bash -c 'cd packages/core && exec node --test "../../$1"' run "$file");;
    *) echo "unknown runner $runner"; exit 9;;
  esac
  log=$logs/$(tr / - <<< "$file").txt; began=$SECONDS
  env -i PATH="$PATH" HOME="$HOME" LANG=C.UTF-8 TERM=dumb TMPDIR="${TMPDIR:-/tmp}" CAIRN_SETUP_NPM_CACHE="$RUNNER_TEMP/engine-cache" CAIRN_SETUP_NPM_OFFLINE=1 "${c[@]}" > "$log" 2>&1 < /dev/null; rc=$?
  ran=$((ran+1)); echo "TEST rc=$rc $((SECONDS-began))s $runner $file $(grep -E '^(ℹ|#) (pass|fail|skipped) ' "$log" | tr '\n' ' ')"
  [ "$rc" = 0 ] || { red+=("$log"); grep -E '^[[:space:]]*(✖|not ok) ' "$log" | sort -u | cut -c1-200 | head -12; }
done < "$list"
for log in ${red[@]+"${red[@]}"}; do echo "::group::$(basename "$log")"; tail -150 "$log" | cut -c1-600; echo '::endgroup::'; done
echo "PART $part of $parts: $ran files, ${#red[@]} red"; [ ${#red[@]} = 0 ]
