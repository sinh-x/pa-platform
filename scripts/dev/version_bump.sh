#!/usr/bin/env bash
# version_bump.sh — bump package versions, generate changelog, tag, and push
# Usage: ./scripts/dev/version_bump.sh [patch|minor|major] [--no-edit] [--force] [--refresh-hash]
set -euo pipefail

BUMP="patch"
NO_EDIT=false
FORCE=false
REFRESH_HASH=false

for arg in "$@"; do
  case "$arg" in
    patch|minor|major) BUMP="$arg" ;;
    --no-edit) NO_EDIT=true ;;
    --force) FORCE=true ;;
    --refresh-hash) REFRESH_HASH=true ;;
    *) echo "Usage: $0 [patch|minor|major] [--no-edit] [--force] [--refresh-hash]"; exit 1 ;;
  esac
done

refresh_pnpm_deps_hash() {
  local last_tag; last_tag=$(git describe --tags --abbrev=0 2>/dev/null || echo "")
  local lock_changed=false
  if [[ -n "$last_tag" ]] && git diff --quiet "$last_tag" -- pnpm-lock.yaml; then
    :
  else
    lock_changed=true
  fi
  git diff --quiet -- pnpm-lock.yaml || lock_changed=true
  [[ "$lock_changed" == false ]] && echo "pnpm-lock.yaml unchanged — skipping hash refresh" && return 0

  command -v nix >/dev/null || { echo "ERROR: nix not available, cannot refresh pnpmDeps.hash"; return 1; }

  echo "pnpm-lock.yaml changed — refreshing flake.nix pnpmDeps.hash"
  # Probe each fixed-output store independently. A cached, still valid
  # coordinator store says nothing about a changed SDK dependency.
  local name selector expr log got
  for name in coordinatorDepsHash extensionDepsHash; do
    selector='pa.packages.${system}.default.pnpmDeps'
    if [[ "$name" == extensionDepsHash ]]; then selector='pa.lib.piExtensionDepsFor system'; fi
    expr="let pa = builtins.getFlake (toString ./.); system = builtins.currentSystem; in ($selector)"
    log=$(mktemp)
    if nix build --impure --no-link --expr "$expr.overrideAttrs (_: { outputHash = builtins.hashString \"sha256\" \"\"; })" >"$log" 2>&1; then
      echo "Unexpected success probing $name" >&2
      return 1
    fi
    got=$(grep -oP 'got:\s+\Ksha256-\S+' "$log" | head -1 || true)
    if [[ -z "$got" ]]; then cat "$log" >&2; rm -f "$log"; return 1; fi
    rm -f "$log"
    sed -i "s|$name = \"sha256-[^\"]*\"|$name = \"$got\"|" flake.nix
    nix build --impure --no-link --expr "$expr" || return 1
  done
  nix build '.?submodules=1#pa-platform' --no-link || return 1
  echo "Both pnpm stores verified"
}

if [[ "$REFRESH_HASH" == true ]]; then
  refresh_pnpm_deps_hash
  exit $?
fi

if [[ -z "${PA_PHASE5_CONFIG_ROOT:-}" ]]; then
  echo "ERROR: PA_PHASE5_CONFIG_ROOT must point to the pinned pa-platform-config checkout"
  exit 1
fi
corepack pnpm verify:paired-config -- --require-origin-develop

CURRENT=$(node -e "process.stdout.write(require('./package.json').version)")
IFS='.' read -r MAJOR MINOR PATCH <<< "$CURRENT"
case "$BUMP" in
  patch) PATCH=$((PATCH + 1)) ;;
  minor) MINOR=$((MINOR + 1)); PATCH=0 ;;
  major) MAJOR=$((MAJOR + 1)); MINOR=0; PATCH=0 ;;
esac
NEW="$MAJOR.$MINOR.$PATCH"

echo "Bumping $CURRENT -> $NEW ($BUMP)"

if [[ "$FORCE" == false ]]; then
  LAST_TAG=$(git describe --tags --abbrev=0 2>/dev/null || echo "")
  RANGE="${LAST_TAG:+${LAST_TAG}..HEAD}"
  if [[ "$BUMP" == "patch" ]]; then
    FEAT_COMMITS=$(git log ${RANGE:-HEAD} --oneline --grep='^feat' 2>/dev/null | wc -l | tr -d ' ')
    if [[ "$FEAT_COMMITS" -gt 0 ]]; then
      echo "WARNING: $FEAT_COMMITS feat commit(s) found since last tag. Consider bumping minor instead."
    fi
  elif [[ "$BUMP" == "minor" ]]; then
    BREAKING_COMMITS=$(git log ${RANGE:-HEAD} --oneline --grep='BREAKING CHANGE' 2>/dev/null | wc -l | tr -d ' ')
    if [[ "$BREAKING_COMMITS" -gt 0 ]]; then
      echo "WARNING: $BREAKING_COMMITS BREAKING CHANGE commit(s) found since last tag. Consider bumping major instead."
    fi
  fi
fi

node -e "
const fs = require('fs');
for (const file of ['package.json', 'packages/pa-core/package.json', 'packages/pi-pa/package.json']) {
  const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
  pkg.version = '$NEW';
  fs.writeFileSync(file, JSON.stringify(pkg, null, 2) + '\n');
}
"

corepack pnpm build
refresh_pnpm_deps_hash || { echo "Aborting bump due to hash-refresh failure"; exit 1; }

if command -v git-cliff &>/dev/null; then
  git-cliff --config cliff.toml --unreleased --tag "v$NEW" --prepend CHANGELOG.md
  echo "Changelog updated."
else
  echo "WARNING: git-cliff not found — skipping changelog generation (run inside nix devshell to enable)"
fi

if [[ "$NO_EDIT" == false ]]; then
  echo "Review CHANGELOG.md before continuing"
  read -r -p "Press Enter to continue (Ctrl+C to abort)..."
fi

git add package.json packages/pa-core/package.json packages/pi-pa/package.json flake.nix
[[ -f CHANGELOG.md ]] && git add CHANGELOG.md
git commit -m "chore: bump version to $NEW"
git tag -a "v$NEW" -m "Release v$NEW ($(date +%Y-%m-%d))"
git push && git push --tags

echo "Done — v$NEW pushed with tag v$NEW"
