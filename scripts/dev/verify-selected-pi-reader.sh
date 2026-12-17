#!/usr/bin/env bash
set -euo pipefail
: "${PA_TEST_PI_CUSTOM_FLAKE:?Supply the pinned pi-custom flake URL for host qualification}"
reader=$(nix build --no-link --print-out-paths --no-write-lock-file --impure --expr '
  let
    pa = builtins.getFlake (toString ./.);
    custom = builtins.getFlake (builtins.getEnv "PA_TEST_PI_CUSTOM_FLAKE");
    system = builtins.currentSystem;
  in pa.lib.selectedPiReaderFor system {
    pi = custom.packages.${system}.pi-custom;
    node = custom.inputs.nixpkgs.legacyPackages.${system}.nodejs_24;
  }')
exec "$reader"
