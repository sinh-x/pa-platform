#!/usr/bin/env bash
# Opt-in pnpm script-shell for a serial reference. Change only the source
# test reporter, leaving the serial stage chain and its exit status intact.
set -eu
tests='tsx --test --test-concurrency=1 "src/**/*.test.ts"'
if [[ ${1-} == -c && ${2-} == *"$tests"* ]]; then
  export TEST_RECORDER_PATH="$PWD/../../scripts/dev/test-record-reporter.mjs"
  recorded='tsx --test --test-concurrency=1 --test-reporter="$TEST_RECORDER_PATH" "src/**/*.test.ts"'
  exec /bin/sh -c "${2/"$tests"/"$recorded"}" "${@:3}"
fi
exec /bin/sh "$@"
