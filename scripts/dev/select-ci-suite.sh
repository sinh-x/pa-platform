#!/usr/bin/env bash
# Required code-suite selection for one CI event.
#
# Release lane (push to main, PR targeting main) keeps the full code inventory.
# Develop integration lane (push to develop, PR targeting develop) runs the
# selected fast suite. Unknown events/branches fail closed instead of choosing a
# weaker suite by accident.
set -euo pipefail

event="${EVENT_NAME:-}"
target=""

case "$event" in
  pull_request) target="${BASE_REF:-}" ;;
  push) target="${REF_NAME:-}" ;;
  *)
    printf '::error::CI code-suite selection received an unsupported event: %s\n' "${event:-<unset>}"
    exit 1
    ;;
esac

case "$target" in
  main) suite=full ;;
  develop) suite=fast ;;
  *)
    printf '::error::CI code-suite selection received an unsupported target branch: %s\n' "${target:-<unset>}"
    exit 1
    ;;
esac

if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
  printf 'suite=%s\n' "$suite" >> "$GITHUB_OUTPUT"
fi
printf 'Required code suite for %s on %s: %s\n' "$event" "$target" "$suite"
