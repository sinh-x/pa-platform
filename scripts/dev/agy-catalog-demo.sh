#!/usr/bin/env bash
# Packaged checks and a private demo of how PA handles the Antigravity model list (PAP-511).
# Every run uses a fake agy and its own empty folders. The real agy, the caller's PA data,
# settings and ticket are never used.
#
#   agy-catalog-demo.sh create OUTPUT DIR   Write the demo launcher DIR/pap511-preview.
#   agy-catalog-demo.sh check OUTPUT DIR    Create it, then run every packaged case. Takes over a minute.
#   agy-catalog-demo.sh short OUTPUT DIR    Run one positive case with each packaged command.
set -Eeuo pipefail

fail() { printf '%s\n' "$1" >&2; exit 2; }
(($# >= 3)) || fail "usage: agy-catalog-demo.sh create|check|short OUTPUT DIR"
action=$1 output=$2 base=$3
shift 3
[[ "$output" == /* && "$base" == /* ]] || fail "OUTPUT and DIR must be absolute paths."
store="$base/pap511"

# Writes the fake agy, the real 23-row list and the launcher. The demo then no longer needs the repository.
create() {
  local here
  here=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
  mkdir -m 700 "$store"
  cp -- "$here/packages/pa-core/src/__tests__/fixtures/agy-1.6.3-models.txt" "$store/models"
  cp -- "${BASH_SOURCE[0]}" "$store/demo.sh"
  printf '#!%s\n' "$output/libexec/pa-platform-node" > "$store/agy"
  cat >> "$store/agy" <<'FAKE_AGY'
// A stand-in for agy. It reads what to do from the files next to it and refuses every unexpected call.
const fs = require("node:fs"), dir = require("node:path").dirname(process.argv[1]), args = process.argv.slice(2);
const state = fs.readFileSync(dir + "/state", "utf8").trim(), log = text => fs.appendFileSync(dir + "/calls", text + "\n");
if (args.length === 1 && args[0] === "models") {
  log("models");
  // PA passes HOME only. The packaged Node wrapper that runs this file adds the others.
  const names = Object.keys(process.env).filter(name => !["HOME", "PATH", "PA_SQLITE_NATIVE_BINDING", "PWD", "OLDPWD", "SHLVL", "_"].includes(name));
  if (process.cwd() !== "/" || names.length) { log("REJECTED query environment"); process.exit(64); }
  fs.writeSync(2, "Fetching available models...\n");
  if (state !== "empty") fs.writeSync(1, fs.readFileSync(dir + "/models"));
  if (state === "overflow") fs.writeSync(1, "extra\tLabel\n".repeat(4000));
  if (state === "stderr") fs.writeSync(2, "PRIVATE diagnostic\n");
  if (state === "change") fs.appendFileSync(process.argv[1], "\n");
  if (state === "exit") process.exit(1);
  // PA stops this after 60 seconds. Without PA it ends by itself.
  if (state === "timeout") setTimeout(() => process.exit(0), 90000);
} else if (fs.existsSync(dir + "/launch") && args.length === 4 && args[0] === "--model" && ["-i", "-p"].includes(args[2])) {
  log(args.slice(0, 3).join(" "));
} else {
  log("REJECTED " + args[0]);
  process.exit(64);
}
FAKE_AGY
  # shellcheck disable=SC2016 # The written file expands this, not this script.
  printf '#!/bin/sh\necho git >> "%s/calls"\nexit 128\n' '${0%/*}' > "$store/git"
  chmod 700 "$store/agy" "$store/git"
  {
    printf '#!/usr/bin/env bash\n# Shows one state of the Antigravity model list with a fake agy: pap511-preview STATE\n'
    printf 'exec bash %q preview %q %q "$@"\n' "$store/demo.sh" "$output" "$base"
  } > "$base/pap511-preview"
  chmod 700 "$base/pap511-preview"
}

ready() {
  local file
  for file in "$output/bin/pa" "$output/bin/pa-agy" "$store/agy" "$store/git" "$store/models"; do
    [[ -f "$file" && -r "$file" ]] || fail "The demo is incomplete. Missing: $file"
  done
  for file in "$output/bin/pa" "$output/bin/pa-agy" "$store/agy"; do
    [[ -x "$file" ]] || fail "The demo is incomplete. Not executable: $file"
  done
}

without() { # LIST ID...: drop exactly these rows
  local list=$1 id
  shift
  for id in "$@"; do
    grep -q "^$id"$'\t' "$list"
    sed -i "/^$id\t/d" "$list"
  done
}

# Sets $run to fresh private folders in the given state. The list is the real one or a stated edit of it.
arena() {
  local state=$1 list
  run=$(mktemp -d "$store/run.XXXXXX")
  mkdir "$run/bin" "$run/home" "$run/usage" "$run/platform" "$run/config" "$run/data" "$run/teams"
  cp -- "$store/agy" "$store/git" "$store/models" "$run/bin/"
  list="$run/bin/models"
  : > "$run/bin/calls"
  echo list > "$run/bin/state"
  case "$state" in
    expanded | restored | help) ;;
    missing) mv "$run/bin/agy" "$run/bin/agy-moved-away" ;;
    17-rows) sed -i '/^claude-/d' "$list" ;;
    24-rows) printf 'future.7_x-1\tFuture model\n' >> "$list" ;;
    reordered) sort -r -o "$list" "$list" ;;
    no-helium) without "$list" gemini-helium-low ;;
    no-helium-family) sed -i '/^gemini-helium-/d' "$list" ;;
    no-high) without "$list" gemini-helium-low gemini-4-carbon-high ;;
    unsupported) sed -i '/^claude-/!d' "$list" ;;
    unavailable) sed -i $'/^gemini-4-neon-low\t/!d' "$list" ;;
    malformed) sed -i $'/^gemini-4-carbon-high\t/a PRIVATE row without a label' "$list" ;;
    late-row) printf 'PRIVATE row without a label\n' >> "$list" ;;
    empty | overflow | stderr | change | exit | timeout) echo "$state" > "$run/bin/state" ;;
    *) fail "Unknown list state: $state" ;;
  esac
}

# Runs one packaged command in $run. Nothing of the caller's environment is passed on.
pa_run() {
  cd "$run"
  env -i PATH="$run/bin" NO_COLOR=1 HOME="$run/home" PA_AI_USAGE_HOME="$run/usage" PA_REGISTRY_DB="$run/usage/registry.db" \
    PA_PLATFORM_HOME="$run/platform" PA_PLATFORM_CONFIG="$run/config" PA_PLATFORM_DATA="$run/data" PA_PLATFORM_TEAMS="$run/teams" \
    "$output/bin/$1" "${@:2}"
}

# --- The demo ---------------------------------------------------------------

# Prints a command, its output as it came, and its exit code.
show() { # EXPECTED-CODE COMMAND...
  local expected=$1 code=0 text
  shift
  text=$(pa_run "$@" 2>&1) || code=$?
  printf '$ %s\n%s\nExit code: %s\n\n' "$*" "$text" "$code"
  [[ "$code" == "$expected" ]] || { echo "The demo expected exit code $expected." >&2; return 1; }
}

preview() {
  local states='expanded, no-helium, no-high, restored, help, malformed, missing, timeout or unavailable' state=${1-} code=1 result=0
  local carbon=(--dry-run --model carbon --effort high) literal=(--dry-run --model gemini-4-carbon-high)
  [[ $# == 1 ]] || fail "Choose exactly one state: $states."
  case "$state" in
    expanded | no-helium | no-high | restored | help | malformed | missing | timeout | unavailable) ;;
    *) fail "Choose exactly one state: $states." ;;
  esac
  ready
  arena "$state"
  trap 'rm -rf -- "$run"' EXIT
  echo "State: $state. This uses a fake agy and private folders."
  echo
  case "$state" in
    help)
      show 0 pa run agy --help || result=1
      show 0 pa-agy --help || result=1 ;;
    expanded | no-helium | restored | no-high)
      [[ "$state" == no-high ]] || code=0
      show 0 pa run agy "${carbon[@]}" || result=1
      show "$code" pa run agy "${literal[@]}" || result=1
      show 0 pa-agy "${carbon[@]}" || result=1
      show "$code" pa-agy "${literal[@]}" || result=1 ;;
    timeout)
      echo "Both commands wait for the full 60 seconds, at the same time."
      echo
      show 1 pa run agy "${carbon[@]}" > "$run/first" 2>&1 &
      show 1 pa-agy "${carbon[@]}" > "$run/second" 2>&1 || result=1
      wait "$!" || result=1
      cat "$run/first" "$run/second" ;;
    *)
      show 1 pa run agy "${carbon[@]}" || result=1
      show 1 pa-agy "${carbon[@]}" || result=1 ;;
  esac
  return "$result"
}

# --- The packaged checks ----------------------------------------------------

snapshot() { (cd "$run" && find . -type d | sort && find . -type f ! -path './bin/calls' ! -path './bin/agy' -print0 | sort -z | xargs -0 sha256sum); }
# A negated command never stops a script by itself, so say it as a result.
absent() { if grep -qE -- "$1" "${@:2}"; then return 1; fi; }
calls() { paste -sd, "$run/bin/calls"; }

# A preview or a refusal: streams, exit code, message, one query at most and no change in any private folder.
still() { # STATE QUERIES EXPECTED-TEXT COMMAND...
  local state=$1 queries=$2 expected=$3 code=0 before out err label
  shift 3
  arena "$state"
  before=$(snapshot)
  out="$run.out" err="$run.err"
  (pa_run "$@") > "$out" 2> "$err" || code=$?
  [[ "$(snapshot)" == "$before" && "$(calls)" == "$queries" ]]
  absent 'PRIVATE|REJECTED|[Cc]laude|'$'\x1b' "$out" "$err"
  if [[ "$expected" == Selected:* ]]; then
    [[ "$code" == 0 && ! -s "$err" ]]
    grep -qxF -- "$expected" "$out"
  else
    [[ "$code" == 1 && ! -s "$out" && "$(wc -m < "$err")" -le 2000 && "$(head -n 1 "$err")" == "agy session did not start." ]]
    grep -qF -- "$expected" "$err"
    for label in Condition Source Reason Correction 'Resume Action'; do [[ "$(grep -o "$label: " "$err" | wc -l)" == 1 ]]; done
  fi
}

# A live run: one query, one native start, and the same selected ID in the notice, primer, registry and arguments.
launch() { # STATE ID FLAG LOWERED COMMAND...
  local state=$1 id=$2 flag=$3 lowered=$4 deployment status
  shift 4
  arena "$state"
  : > "$run/bin/launch"
  (pa_run "$@") > "$run.out" 2> "$run.err"
  deployment=$(ls "$run/usage/deployments")
  [[ "$deployment" =~ ^d-[a-f0-9]{6}$ ]]
  status=$(pa_run pa status --wait "$deployment")
  [[ "$status" == *partial* ]]
  status=$(pa_run pa registry list --json)
  [[ "$status" == *"$deployment"* && "$status" == *"$id"* ]]
  [[ "$(sed '/^git$/d' "$run/bin/calls" | paste -sd,)" == "models,--model $id $flag" ]]
  grep -qF "Selected: $id, effort " "$run.err"
  grep -qF "Selected: $id, effort " "$run/usage/deployments/$deployment/primer.md"
  [[ "$(grep -c 'PA selected the highest lower level' "$run.err" || true)" == "$lowered" ]]
}

timed_out() {
  local from=$SECONDS
  still timeout models 'The model query timed out at 60 seconds' "$@"
  ((SECONDS - from >= 60 && SECONDS - from < 80))
}

demo_state() { # STATE EXPECTED-TEXT
  "$base/pap511-preview" "$1" > "$store/demo-$1.out" 2>&1
  grep -qF -- "$2" "$store/demo-$1.out"
  [[ "$(grep -c '^Exit code: ' "$store/demo-$1.out")" == "$3" ]]
  absent 'PRIVATE|REJECTED' "$store/demo-$1.out"
}

names=()
begin() { # NAME FUNCTION ARGUMENTS...: run one case beside the others
  local name=$1
  shift
  names+=("$name")
  while (($(jobs -rp | wc -l) >= limit)); do sleep 0.05; done
  (
    trap 'echo "line $LINENO: $BASH_COMMAND" >&2' ERR
    "$@"
    : > "$store/passed-${#names[@]}"
  ) 2> "$store/log-${#names[@]}" &
}
finish() {
  local i failed=0
  wait
  for i in "${!names[@]}"; do
    [[ -e "$store/passed-$((i + 1))" ]] && continue
    failed=1
    echo "Packaged agy case failed: ${names[i]}" >&2
    cat "$store/log-$((i + 1))" >&2
  done
  ((failed == 0)) || exit 1
  echo "Packaged agy model list: ${#names[@]} cases passed."
}

high='Selected: gemini-4-carbon-high, effort high.' medium='Selected: gemini-4-carbon-medium, effort medium.'
family=(--dry-run --model carbon --effort high) literal=(--dry-run --model gemini-4-carbon-high)
limit=10

check() {
  local command name state text form
  local unusable=(
    'missing||PA could not locate a usable agy executable' 'change|models|PA could no longer verify the same agy executable'
    'late-row|models|PA received an invalid model list' 'malformed|models|PA received an invalid model list'
    'overflow|models|exceeded the 32 KiB output limit' 'stderr|models|wrote an unexpected diagnostic'
    'empty|models|returned no entries' 'exit|models|The model query failed' 'unsupported|models|Source: Model availability.'
    'unavailable|models|Source: Model availability.'
  )
  # The slow cases only wait, so they start first and do not count as load.
  limit=14
  for name in 'pa run agy' pa-agy; do
    read -ra command <<< "$name"
    begin "$name: timeout" timed_out "${command[@]}" "${family[@]}"
  done
  begin 'demo: timeout' demo_state timeout 'timed out at 60 seconds' 2
  for name in 'pa run agy' pa-agy; do
    read -ra command <<< "$name"
    for state in expanded 17-rows 24-rows reordered no-helium-family restored; do
      begin "$name: $state, family" still "$state" models "$high" "${command[@]}" "${family[@]}"
      begin "$name: $state, exact" still "$state" models "$high" "${command[@]}" "${literal[@]}"
    done
    begin "$name: no-high, family" still no-high models "$medium" "${command[@]}" "${family[@]}"
    begin "$name: no-high, exact" still no-high models 'Source: Model availability.' "${command[@]}" "${literal[@]}"
    for text in "${unusable[@]}"; do
      IFS='|' read -r state form text <<< "$text"
      begin "$name: $state" still "$state" "$form" "$text" "${command[@]}" "${family[@]}"
      begin "$name: $state, headless" still "$state" "$form" "$text" "${command[@]}" --headless --objective test --model carbon --effort high
    done
    begin "$name: settings" still expanded '' 'Source: Model settings.' "${command[@]}" --dry-run --model claude-opus-5-5-high
    begin "$name: foreground" launch expanded gemini-4-carbon-high -i 0 "${command[@]}" --objective test --model carbon --effort high
    begin "$name: headless" launch no-high gemini-4-carbon-medium -p 1 "${command[@]}" --headless --objective test --model carbon --effort high
    begin "$name: tracking-only" launch no-high gemini-4-carbon-medium -i 1 "${command[@]}" --tracking-only --objective test --model carbon --effort high
  done
  for state in expanded no-helium restored; do begin "demo: $state" demo_state "$state" "$high" 4; done
  begin 'demo: no-high' demo_state no-high "$medium" 4
  begin 'demo: help' demo_state help 'PA selects only supported variants of the four supported families.' 2
  begin 'demo: malformed' demo_state malformed 'PA received an invalid model list' 2
  begin 'demo: missing' demo_state missing 'PA could not locate a usable agy executable' 2
  begin 'demo: unavailable' demo_state unavailable 'Source: Model availability.' 2
  finish
}

case "$action" in
  preview) preview "$@" ;;
  create) create && ready ;;
  check) create && ready && check ;;
  short)
    create
    ready
    begin 'pa run agy' still expanded models "$high" pa run agy "${family[@]}"
    begin 'pa-agy' still expanded models "$high" pa-agy "${family[@]}"
    finish ;;
  *) fail "Unknown action: $action" ;;
esac
