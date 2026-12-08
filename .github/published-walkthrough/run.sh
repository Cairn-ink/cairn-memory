#!/usr/bin/env bash
# Install a published @cairn-ink/memory from npm into a fresh home, the way a user would, and walk through it:
# setup --local, setup --local again (prepares the upgrade), local-cutover --confirm, then walk.mjs.
# No key, no login. The Claude Code CLI is installed only so that setup has a client to register.
# Usage: run.sh <version> <work-dir> <walk-dir>, where <walk-dir> holds walk.mjs and its node_modules.
set -uo pipefail
version=$1 work=$2 walk=$3
home=$work/home logs=$work/logs
mkdir -p "$home" "$work/tmp" "$logs"
node_bin=$(dirname "$(command -v node)")
user_path="$work/cli/node_modules/.bin:$node_bin:/usr/bin:/bin"
run_as_user() { # name, then the command
  local name=$1; shift
  local started=$SECONDS
  env -i HOME="$home" TMPDIR="$work/tmp" PATH="$user_path" LANG=en_US.UTF-8 \
    npm_config_cache="$work/npm" npm_config_update_notifier=false DISABLE_AUTOUPDATER=1 \
    "$@" < /dev/null > "$logs/$name.txt" 2>&1
  local rc=$?
  echo "$name rc=$rc $((SECONDS - started))s" | tee -a "$logs/steps.txt"
  return $rc
}
expect() { # name, text that the step's output must contain
  grep -qF -- "$2" "$logs/$1.txt" || { echo "$1: missing \"$2\"" | tee -a "$logs/steps.txt"; return 1; }
}
{
  echo "version $version"
  echo "node $(node --version)"
  echo "claude $(PATH="$user_path" claude --version 2>&1 | head -1)"
  echo "os $(uname -srm)"
  if command -v sw_vers > /dev/null; then echo "macos $(sw_vers -productVersion)"; fi
  echo "npm latest $(npm view @cairn-ink/memory version 2> /dev/null)"
  echo "integrity $(npm view "@cairn-ink/memory@$version" dist.integrity 2> /dev/null)"
} > "$logs/versions.txt"
cat "$logs/versions.txt"
status=0
run_as_user setup-1 npx -y "@cairn-ink/memory@$version" setup --local && expect setup-1 'Local memory setup complete' &&
run_as_user setup-2 npx -y "@cairn-ink/memory@$version" setup --local && expect setup-2 'Local cutover verified' &&
run_as_user confirm npx -y "@cairn-ink/memory@$version" local-cutover --confirm && expect confirm 'Local cutover active' &&
run_as_user walk node "$walk/walk.mjs" "$logs/walk.json" || status=1
run_as_user status npx -y "@cairn-ink/memory@$version" status || true
echo "result $([ $status = 0 ] && echo passed || echo failed)" | tee -a "$logs/steps.txt"
exit $status
