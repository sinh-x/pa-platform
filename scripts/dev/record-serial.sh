#!/usr/bin/env bash
# Opt-in pnpm script-shell. Keep the serial commands and their && semantics.
# Only successful steps get a receipt. A changed chain must be re-evaluated
# before its log can serve as a reference.
set -eu
if [[ ${1-} != -c ]]; then exec /bin/sh "$@"; fi

command=$2
tests='tsx --test --test-concurrency=1 "src/**/*.test.ts"'
recorded=""
if [[ $command == *"$tests"* ]]; then
  export TEST_RECORDER_PATH="$PWD/../../scripts/dev/test-record-reporter.mjs"
  recorded='tsx --test --test-concurrency=1 --test-reporter="$TEST_RECORDER_PATH" "src/**/*.test.ts"'
  command=${command/"$tests"/"$recorded"}
fi

# These two pnpm scripts are simple && chains. Leave other scripts untouched.
case "$command" in
  'corepack pnpm --filter @pa-platform/pa-core build && corepack pnpm run test:drivers:run && '*'--workspace-concurrency=1 test:source') ;;
  'node scripts/validate-extension-sources.mjs && '*"$recorded"*' && node scripts/bundle-extension-sources.mjs')
    if [[ -z $recorded ]]; then exec /bin/sh "$@"; fi ;;
  *) exec /bin/sh -c "$command" "${@:3}" ;;
esac
remaining=$command
command=''
bundleStage=ordinary
while [[ -n $remaining ]]; do
  step=${remaining%%' && '*}
  command+="$step"
  case "$step" in
    'corepack pnpm --filter @pa-platform/pa-core build') stage=build ;;
    'corepack pnpm run test:drivers:run') stage=drivers ;;
    'corepack pnpm run test:implement-boundary') stage=boundary ;;
    'node scripts/validate-extension-sources.mjs') stage=validation ;;
    'node scripts/bundle-extension-sources.mjs') stage=$bundleStage; bundleStage=restore ;;
    'tsx --test "scripts/**/*.test.mjs"') stage=pi-scripts ;;
    PI_PA_PLUGIN_SELECTION=*' node scripts/bundle-extension-sources.mjs') stage=plugins ;;
    *) stage='' ;;
  esac
  if [[ -n $stage ]]; then
    command+=" && echo '{\"event\":\"stage-end\",\"stage\":\"$stage\",\"outcome\":\"completed\"}'"
  fi
  if [[ $step == "$remaining" ]]; then break; fi
  remaining=${remaining#*' && '}
  command+=' && '
done
exec /bin/sh -c "$command" "${@:3}"
