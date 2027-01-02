#!/usr/bin/env bash
# Packaged checks and a private demo of how PA handles the Antigravity model list (PAP-511).
# Every run uses a fake agy and its own empty folders. The real agy, the caller's PA data,
# settings and ticket are never used.
#
#   agy-catalog-demo.sh create OUTPUT DIR   Write the demo launcher DIR/pap511-preview. DIR must not hold one yet.
#   agy-catalog-demo.sh check OUTPUT DIR    Create it, then run every packaged case. Takes over a minute.
#   agy-catalog-demo.sh short OUTPUT DIR    Run one positive case with each packaged command.
set -Eeuo pipefail

fail() { printf '%s\n' "$1" >&2; exit 2; }
(($# >= 3)) || fail "usage: agy-catalog-demo.sh create|check|short OUTPUT DIR"
action=$1 output=$2 base=$3
shift 3
[[ "$output" == /* && "$base" == /* ]] || fail "OUTPUT and DIR must be absolute paths."
store="$base/pap511"
# Where each run gets its own folders.
runs=$store

# Writes the fake agy, the real 23-row list and the launcher. The demo then no longer needs the repository.
create() {
  local here
  here=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
  [[ ! -e "$base/pap511-preview" && ! -L "$base/pap511-preview" ]] || fail "$base already holds a demo. Choose an empty folder."
  mkdir -m 700 "$store"
  cp -- "$here/packages/pa-core/src/__tests__/fixtures/agy-1.6.3-models.txt" "$store/models"
  cp -- "${BASH_SOURCE[0]}" "$store/demo.sh"
  printf '#!%s\n' "$output/libexec/pa-platform-node" > "$store/agy"
  cat >> "$store/agy" <<'FAKE_AGY'
// A stand-in for agy. It reads what to do from the files next to it and refuses every unexpected call.
const fs = require("node:fs"), dir = require("node:path").dirname(process.argv[1]), args = process.argv.slice(2);
const state = fs.readFileSync(dir + "/state", "utf8").trim(), log = text => fs.appendFileSync(dir + "/calls", text + "\n");
// Every folder PA passes on must be the private one of this run. A model query gets HOME only, a launch also the PA data folders.
const own = { HOME: "home", PA_AI_USAGE_HOME: "usage", PA_REGISTRY_DB: "usage/registry.db", PA_PLATFORM_HOME: "platform", PA_PLATFORM_CONFIG: "config", PA_PLATFORM_DATA: "data" };
for (const [name, path] of Object.entries(own)) {
  if (args[0] === "models" && name !== "HOME") continue;
  if (process.env[name] !== require("node:path").join(dir, "..", path)) { log("REJECTED folder " + name); process.exit(64); }
}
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
  // PA must have told the caller about the choice before this start. The caller writes its errors next to its folder.
  if (!fs.readFileSync(require("node:path").dirname(dir) + ".err", "utf8").includes("Selected: " + args[1] + ", effort ")) log("REJECTED start before the notice");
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

# Writes the settings of one source into the private folders of $run. Each source names another choice.
settings() { # SOURCE
  local defaults='defaults:\n  agy_model: %s\n  agy_reasoning_effort: %s\n'
  local team='name: %s\ndescription: Demo\nobjective: Demo\nagents: []\nagy_model: %s\nreasoning_effort: %s\n'
  local mode='default_mode: implement\ndeploy_modes:\n  - id: implement\n    label: Implement\n  - id: manager\n    label: Manager\n    agy_model: %s\n    agy_reasoning_effort: %s\n'
  # shellcheck disable=SC2059 # The formats are the constants above.
  case "$1" in
    none) ;;
    external) printf "$defaults" helium max > "$run/platform/config.yaml" ;;
    local)
      settings external
      printf "$defaults" hydrogen low > "$run/config/config.yaml" ;;
    team)
      settings local
      printf "$team" analyst carbon xhigh > "$run/teams/analyst.yaml" ;;
    mode)
      settings local
      { printf "$team" builder neon low && printf "$mode" hydrogen high; } > "$run/teams/builder.yaml" ;;
    lower)
      printf "$defaults" neon low | tee "$run/platform/config.yaml" > "$run/config/config.yaml"
      { printf "$team" builder neon low && printf "$mode" neon low; } > "$run/teams/builder.yaml" ;;
    *) fail "Unknown settings: $1" ;;
  esac
}

# Sets $run to fresh private folders in the given state. The list is the real one or a stated edit of it.
# STATE+SOURCE also writes settings.
arena() {
  local state=${1%%+*} source=none list
  [[ "$1" != *+* ]] || source=${1#*+}
  run=$(mktemp -d "$runs/run.XXXXXX")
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
  settings "$source"
}

# Runs one packaged command in $run. Nothing of the caller's environment is passed on.
pa_run() {
  cd "$run"
  env -i PATH="$run/bin" NO_COLOR=1 HOME="$run/home" PA_AI_USAGE_HOME="$run/usage" PA_REGISTRY_DB="$run/usage/registry.db" \
    PA_PLATFORM_HOME="$run/platform" PA_PLATFORM_CONFIG="$run/config" PA_PLATFORM_DATA="$run/data" PA_PLATFORM_TEAMS="$run/teams" \
    "$output/bin/$1" "${@:2}"
}

# --- The packaged checks ----------------------------------------------------

snapshot() { (cd "$run" && find . -type d | sort && find . -type f ! -path './bin/calls' ! -path './bin/agy' -print0 | sort -z | xargs -0 sha256sum); }
# A negated command never stops a script by itself, so say it as a result.
absent() { if grep -qE -- "$1" "${@:2}"; then return 1; fi; }
calls() { paste -sd, "$run/bin/calls"; }

# Runs one command in fresh folders of a state. Sets $run, $before, $asked and $code, which the caller declares.
attempt() { # STATE COMMAND...
  arena "$1"
  shift
  asked="$*"
  before=$(snapshot)
  (pa_run "$@") > "$run.out" 2> "$run.err" || code=$?
}

# The complete message for each refusal, written here apart from the product text.
refusal() { # CAUSE
  local source='Model inventory' reason ask impact=none need='original request' retry more=''
  local private='If authorized, run agy models privately. '
  case "$1" in
    unavailable)
      reason='PA could not locate a usable agy executable, so it could not request models'
      ask='Ask the installation owner to check the agy installation and command search path'
      retry='Retry once the owner confirms PA can find agy' ;;
    changed)
      reason='PA could no longer verify the same agy executable after the query, so it discarded the list'
      ask='Ask the installation owner to check whether the active agy installation changed'
      retry='Retry once the owner confirms the same installation is available throughout the check' ;;
    timeout)
      reason='The model query timed out at 60 seconds, so PA has no verified list'
      ask='Ask the service owner to investigate model list response time'
      retry='Retry once the owner confirms the listing completes within 60 seconds' more=$private ;;
    command)
      reason='The model query failed, so PA could not verify the list'
      ask='Ask the installation owner to investigate why the model query failed'
      retry='Retry once the query can complete successfully' more=$private ;;
    oversize)
      reason='The model query exceeded the 32 KiB output limit, so PA discarded the result'
      ask='Ask the PA maintainer to review the output size and supported limit'
      retry='Retry once the maintainer confirms the output fits the supported limit' ;;
    stderr)
      reason='The model query wrote an unexpected diagnostic, so PA could not verify the list'
      ask='Ask the installation owner to review why the model query emitted an unexpected diagnostic'
      retry='Retry once the command returns only expected diagnostics' ;;
    malformed)
      reason='PA received an invalid model list, so it could not verify the selection'
      ask='Ask the PA maintainer to check the model list format and duplicate entries'
      retry='Retry once the maintainer confirms the list is valid' more=$private ;;
    empty)
      reason='The model query returned no entries, so PA cannot select a model'
      ask='Ask the installation owner to check why the model list is empty'
      retry='Retry once the model query returns a valid list' more=$private ;;
    settings)
      source='Model settings' impact=read-only need='the original request'
      reason='PA could not read a valid model and effort pair from the command, mode, team or PA settings. Use neon, carbon, hydrogen, helium or their supported exact variants. An explicit effort must match an exact ID'
      ask='Check the request and selected settings with the configuration owner. Compare with pa run agy --help for supported names and effort levels'
      retry='Retry after the settings are readable and supported' ;;
    availability)
      source='Model availability' impact=read-only need='access to the same installation'
      reason='The exact variant is absent or this family has no listed level at or below your request'
      ask="${private}Compare only the listed variants of neon, carbon, hydrogen or helium with the intended ID and effort"
      retry='Retry when the intended choice is available' ;;
    *) fail "Unknown cause: $1" ;;
  esac
  [[ -z "$more" ]] || more=" ${more}Impact: read-only. Actor: operator. Approval: none. Prerequisite: same installation."
  printf 'agy session did not start.\nCondition: PA did not start an agy job. Source: %s. Reason: %s. ' "$source" "$reason"
  printf 'Correction: %s. Impact: %s. Actor: operator. Approval: none. Prerequisite: %s.%s ' "$ask" "$impact" "$need" "$more"
  printf 'Resume Action: %s. PA checks again.\n' "$retry"
}

# Help, a preview or a refusal: streams, exit code, message, the exact queries and no change in any private folder.
# EXPECTED is help, the cause of a refusal, or a selection: REQUESTED LEVEL ID APPLIED.
judge() { # QUERIES EXPECTED
  local queries=$1 expected=$2 out="$run.out" err="$run.err" requested level id applied flag=-i
  [[ "$(snapshot)" == "$before" && "$(calls)" == "$queries" ]]
  absent 'PRIVATE|REJECTED|[Cc]laude|'$'\x1b' "$out" "$err"
  if [[ "$expected" == help ]]; then
    [[ "$code" == 0 && ! -s "$err" && "$(< "$out")" == *"$help_models"*"$help_list"* ]]
  elif [[ "$expected" == *' '* ]]; then
    read -r requested level id applied <<< "$expected"
    [[ "$asked" != *--headless* ]] || flag=-p
    [[ "$code" == 0 && ! -s "$err" ]]
    # Exactly these lines, in this order.
    [[ "$(grep -E '^(Requested|Selected|The requested level|Proposed command)' "$out")" == "$(
      echo "Requested: $requested, effort $level."
      echo "Selected: $id, effort $applied."
      [[ "$level" == "$applied" ]] || echo 'The requested level is unavailable. Preview uses the highest lower level in this family. Check the selection before relying on it.'
      echo "Proposed command: agy --model $id $flag <private prompt>"
    )" ]]
  else
    [[ "$code" == 1 && ! -s "$out" && "$(wc -m < "$err")" -le 2000 ]]
    # The whole message, with its last line break.
    refusal "$expected" | cmp -s - "$err"
  fi
}

still() { # STATE QUERIES EXPECTED COMMAND...
  local code=0 before
  attempt "$1" "${@:4}"
  judge "$2" "$3"
}

# A live run: one query, one native start, and the same selected ID in the notice, primer, registry and arguments.
launch() { # STATE EXPECTED FLAG COMMAND...
  local state=$1 flag=$3 requested level id applied deployment status file lines
  read -r requested level id applied <<< "$2"
  shift 3
  arena "$state"
  : > "$run/bin/launch"
  (pa_run "$@") > "$run.out" 2> "$run.err"
  deployment=$(ls "$run/usage/deployments")
  [[ "$deployment" =~ ^d-[a-f0-9]{6}$ ]]
  status=$(pa_run pa status --wait "$deployment")
  [[ "$status" == *partial* ]]
  pa_run pa registry list --json > "$run.registry"
  "$output/libexec/pa-platform-node" -e '
    const [file, deployment, agy] = process.argv.slice(1);
    const rows = JSON.parse(require("node:fs").readFileSync(file, "utf8")).map(row => [row.deploy_id, row.status, row.models]);
    require("node:assert/strict").deepEqual(rows, [[deployment, "partial", { agy }]]);
  ' "$run.registry" "$deployment" "$id"
  [[ "$(sed '/^git$/d' "$run/bin/calls" | paste -sd,)" == "models,--model $id $flag" ]]
  lines="Requested: $requested, effort $level. Selected: $id, effort $applied."
  [[ "$level" == "$applied" ]] || lines+=$'\nThe requested level is unavailable. PA selected the highest lower level in the same family.'
  for file in "$run.err" "$run/usage/deployments/$deployment/primer.md"; do
    [[ "$(grep -E '^(Requested:|The requested level)' "$file")" == "$lines" ]]
    absent 'PRIVATE|REJECTED|[Ff]uture|orchestrator|claude-(fable|opus|sonnet|haiku)|'$'\x1b' "$file"
  done
}

# One selection in one form of the command.
selects() { # STATE EXPECTED FORM COMMAND...
  local state=$1 expected=$2
  case "$3" in
    dry-run) still "$state" models "$expected" "${@:4}" --dry-run ;;
    foreground) launch "$state" "$expected" -i "${@:4}" --objective test ;;
    headless) launch "$state" "$expected" -p "${@:4}" --headless --objective test ;;
    tracking-only) launch "$state" "$expected" -i "${@:4}" --tracking-only --objective test ;;
    *) fail "Unknown form: $3" ;;
  esac
}

timed_out() {
  local from=$SECONDS
  still timeout models timeout "$@"
  ((SECONDS - from >= 60 && SECONDS - from < 80))
}

# The demo checks each of its commands itself and then ends with 0. This confirms what a person sees.
demo_state() { # STATE EXPECTED-TEXT TIMES COMMANDS
  "$base/pap511-preview" "$1" > "$store/demo-$1.out" 2>&1
  [[ "$(grep -cF -- "$2" "$store/demo-$1.out")" == "$3" && "$(grep -c '^Exit code: ' "$store/demo-$1.out")" == "$4" ]]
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

# --- The demo ---------------------------------------------------------------

# Shows one command, its output as it came and its exit code. Then checks it like a packaged case.
show() { # STATE QUERIES EXPECTED COMMAND...
  local code=0 before
  attempt "$1" "${@:4}"
  printf '$ %s\n' "${*:4}"
  cat "$run.out" "$run.err"
  printf 'Exit code: %s\n\n' "$code"
  judge "$2" "$3"
}

preview() {
  local states='expanded, no-helium, no-high, restored, help, malformed, missing, timeout or unavailable' state=${1-} name first removed
  local exact=$same close=$high queries=models cause
  [[ $# == 1 ]] || fail "Choose exactly one state: $states."
  case "$state" in
    expanded | no-helium | restored) ;;
    no-high) close=$medium exact=availability ;;
    help | malformed | timeout) cause=$state ;;
    missing) queries='' cause=unavailable ;;
    unavailable) cause=availability ;;
    *) fail "Choose exactly one state: $states." ;;
  esac
  ready
  runs=$(mktemp -d "$store/demo.XXXXXX")
  trap 'rm -rf -- "$runs"' EXIT
  trap 'echo "The demo did not show the expected result." >&2' ERR
  echo "State: $state. This uses a fake agy and private folders."
  echo
  case "$state" in
    help)
      show help '' help pa run agy --help
      show help '' help pa-agy --help ;;
    expanded | no-helium | restored | no-high)
      # Read from the list this state really uses, so that a person can see what changed.
      arena "$state"
      removed=$({ grep -vxFf "$run/bin/models" "$store/models" || true; } | cut -f 1 | paste -sd ' ')
      echo "Listed models: $(wc -l < "$run/bin/models") of $(wc -l < "$store/models"). Removed: ${removed:-none}."
      echo
      for name in 'pa run agy' pa-agy; do
        read -ra command <<< "$name"
        show "$state" models "$close" "${command[@]}" "${family[@]}"
        show "$state" models "$exact" "${command[@]}" "${literal[@]}"
      done ;;
    timeout)
      echo "Both commands wait for the full 60 seconds, at the same time."
      echo
      show timeout models "$cause" pa run agy "${family[@]}" > "$runs/first" 2>&1 &
      first=$!
      show timeout models "$cause" pa-agy "${family[@]}" > "$runs/second" 2>&1 &
      wait "$!" || state=failed
      wait "$first" || state=failed
      cat "$runs/first" "$runs/second"
      [[ "$state" == timeout ]] ;;
    *)
      show "$state" "$queries" "$cause" pa run agy "${family[@]}"
      show "$state" "$queries" "$cause" pa-agy "${family[@]}" ;;
  esac
}

# Selections: the requested name and level, then the selected ID and its level.
high='carbon high gemini-4-carbon-high high' medium='carbon high gemini-4-carbon-medium medium'
same='gemini-4-carbon-high high gemini-4-carbon-high high'
carbon=(--model carbon --effort high) exactly=(--model gemini-4-carbon-high)
family=(--dry-run "${carbon[@]}") literal=(--dry-run "${exactly[@]}")
help_models='  --model NAME         neon (default), carbon, hydrogen, helium or a supported exact variant:
                       gemini-4-neon-LEVEL, gemini-4-carbon-LEVEL, gemini-4-hydrogen-LEVEL
                       or gemini-helium-LEVEL.
  --effort LEVEL       low, medium (default), high, xhigh or max. A family may use a lower level.
'
help_list='
With authorized access to the same working installation, run agy models privately to
inspect listed IDs. PA selects only supported variants of the four supported families.
A separate query can differ.
'
limit=10

check() {
  local command name state cause queries form expected
  local -a request
  local unusable=(
    'missing||unavailable' 'change|models|changed' 'late-row|models|malformed' 'malformed|models|malformed' 'overflow|models|oversize'
    'stderr|models|stderr' 'empty|models|empty' 'exit|models|command' 'unsupported|models|availability' 'unavailable|models|availability'
  )
  # Without a model or level on the command line each source in turn decides. The last one is overruled by the command line.
  local sources=(
    'expanded|neon medium gemini-4-neon-medium medium|'
    'expanded+external|helium max gemini-helium-xhigh xhigh|'
    'expanded+local|hydrogen low gemini-4-hydrogen-low low|'
    'expanded+team|carbon xhigh gemini-4-carbon-high high|--team analyst'
    'expanded+mode|hydrogen high gemini-4-hydrogen-high high|--team builder --mode manager'
    "24-rows+lower|$high|--team builder --mode manager ${carbon[*]}"
  )
  # The slow cases only wait, so they start first and do not count as load.
  limit=14
  for name in 'pa run agy' pa-agy; do
    read -ra command <<< "$name"
    begin "$name: timeout" timed_out "${command[@]}" "${family[@]}"
  done
  begin 'demo: timeout' demo_state timeout 'timed out at 60 seconds' 2 2
  for name in 'pa run agy' pa-agy; do
    read -ra command <<< "$name"
    for form in dry-run foreground headless tracking-only; do
      for state in expanded 17-rows 24-rows reordered; do
        begin "$name: $state, family, $form" selects "$state" "$high" "$form" "${command[@]}" "${carbon[@]}"
      done
      begin "$name: no-high, family, $form" selects no-high "$medium" "$form" "${command[@]}" "${carbon[@]}"
      begin "$name: 24-rows, exact, $form" selects 24-rows "$same" "$form" "${command[@]}" "${exactly[@]}"
      for expected in "${sources[@]}"; do
        read -ra request <<< "${expected##*|}"
        IFS='|' read -r state expected _ <<< "$expected"
        begin "$name: $state, $form" selects "$state" "$expected" "$form" "${command[@]}" "${request[@]}"
      done
      case "$form" in
        dry-run) request=(--dry-run) ;;
        foreground) request=(--objective test) ;;
        *) request=("--$form" --objective test) ;;
      esac
      for cause in "${unusable[@]}"; do
        IFS='|' read -r state queries cause <<< "$cause"
        begin "$name: $state, $form" still "$state" "$queries" "$cause" "${command[@]}" "${request[@]}" "${carbon[@]}"
      done
      begin "$name: no-high, exact, $form" still no-high models availability "${command[@]}" "${request[@]}" "${exactly[@]}"
      begin "$name: settings, $form" still expanded '' settings "${command[@]}" "${request[@]}" --model claude-opus-5-5-high
    done
    for state in no-helium-family restored; do
      begin "$name: $state, family" still "$state" models "$high" "${command[@]}" "${family[@]}"
    done
    for state in expanded 17-rows reordered no-helium-family restored; do
      begin "$name: $state, exact" still "$state" models "$same" "${command[@]}" "${literal[@]}"
    done
  done
  for state in expanded no-helium restored; do begin "demo: $state" demo_state "$state" 'Selected: gemini-4-carbon-high, effort high.' 4 4; done
  begin 'demo: no-high' demo_state no-high 'Selected: gemini-4-carbon-medium, effort medium.' 2 4
  begin 'demo: help' demo_state help 'PA selects only supported variants of the four supported families.' 2 2
  begin 'demo: malformed' demo_state malformed 'PA received an invalid model list' 2 2
  begin 'demo: missing' demo_state missing 'PA could not locate a usable agy executable' 2 2
  begin 'demo: unavailable' demo_state unavailable 'Source: Model availability.' 2 2
  finish
}

# Each step stands alone. In "create && check" Bash would go on after an error inside create.
case "$action" in
  preview) preview "$@" ;;
  create)
    create
    ready ;;
  check)
    create
    ready
    check ;;
  short)
    create
    ready
    begin 'pa run agy' still expanded models "$high" pa run agy "${family[@]}"
    begin 'pa-agy' still expanded models "$high" pa-agy "${family[@]}"
    finish ;;
  *) fail "Unknown action: $action" ;;
esac
