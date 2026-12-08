#!/usr/bin/env bash
# PPA has one maintained Fish completion; no cross-runtime generation remains.
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
fish --no-config --no-execute "$root/completions/ppa.fish"
printf '%s\n' 'Validated completions/ppa.fish'
