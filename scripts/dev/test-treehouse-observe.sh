#!/usr/bin/env bash
set -euo pipefail
umask 077
src=$(cd "$(dirname "$0")/../../nix/treehouse-observe" && pwd -P)
tmp=$(mktemp -d /tmp/treehouse-observe.XXXXXXXX)
trap 'rm -rf -- "$tmp"' EXIT
export HOME=$tmp/home XDG_CONFIG_HOME=$tmp/config XDG_CACHE_HOME=$tmp/cache TREEHOUSE_ROOT=$tmp/root
export GOCACHE=$tmp/build GOPATH=$tmp/go GOMODCACHE=$tmp/modules TMPDIR=$tmp
mkdir "$HOME" "$TREEHOUSE_ROOT"
if [[ $# == 1 ]]; then
  cp -- "$1" "$tmp/source"
else
  curl -qfsS https://codeload.github.com/kunchenguid/treehouse/tar.gz/f168807c583ec3afaec7635806b3688d5530e945 -o "$tmp/source"
fi
[[ $(openssl dgst -sha256 -binary "$tmp/source" | base64) == fAR9nipnLKSsv45L+83okt+3AX3wjEBLOIZY1Evqkok= ]]
mkdir "$tmp/src"
cd "$tmp/src"
tar xf ../source --strip-components=1
# Resolve only the pinned public module graph, before adding any local files.
run_clean() {
  env -i PATH="$PATH" HOME="$HOME" XDG_CONFIG_HOME="$XDG_CONFIG_HOME" XDG_CACHE_HOME="$XDG_CACHE_HOME" \
    TREEHOUSE_ROOT="$TREEHOUSE_ROOT" TMPDIR="$TMPDIR" GOCACHE="$GOCACHE" GOPATH="$GOPATH" GOMODCACHE="$GOMODCACHE" \
    GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_OPTIONAL_LOCKS=0 \
    GOENV=off GOTOOLCHAIN=local GOWORK=off CGO_ENABLED=0 GOVCS='*:off' GOPROXY=off "$@"
}
run_clean GOPROXY=https://proxy.golang.org go mod download -modcacherw
run_clean go mod vendor
vendor_hash=$(run_clean nix hash path --type sha256 --sri vendor)
grep -Fxq "  vendorHash = \"$vendor_hash\";" "$src.nix" || {
  echo "Unexpected Treehouse vendor hash $vendor_hash" >&2
  exit 1
}
mkdir cmd/treehouse-observe
cp "$src"/{observe,observe_linux,observe_test,observe_linux_test}.go internal/pool/
cp "$src/observation.golden.json" internal/pool/
cp "$src/main.go" cmd/treehouse-observe/
run_clean go build -buildvcs=false -mod=vendor -o "$tmp/observer" ./cmd/treehouse-observe
run_clean OBSERVER_TEST_BINARY="$tmp/observer" go test -buildvcs=false -mod=vendor -count=1 -v -run '^TestObservePA' ./internal/pool | tee "$tmp/log"
[[ $(grep -c '^--- PASS: TestObservePA' "$tmp/log") -ge 11 ]]
! grep -q 'SKIP:' "$tmp/log" || exit 1
