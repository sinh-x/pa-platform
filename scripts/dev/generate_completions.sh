#!/usr/bin/env bash
# Validate maintained Fish sources without rewriting them.
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
for completion in pa-common ppa cpa pa; do
    fish --no-config --no-execute "$root/completions/$completion.fish"
    printf 'Validated completions/%s.fish\n' "$completion"
done
