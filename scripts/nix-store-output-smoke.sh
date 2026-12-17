#!/usr/bin/env bash
set -euo pipefail

capture_fixture=${PAP183_SMOKE_CAPTURE_FIXTURE:-}
if [[ -n "$capture_fixture" && ("${PAP183_SMOKE_TEST_FIXTURES:-}" != 1 || ! "$capture_fixture" =~ ^(success|failure)$) ]]; then
  echo "PAP183_SMOKE_CAPTURE_FIXTURE requires PAP183_SMOKE_TEST_FIXTURES=1 and success or failure" >&2
  exit 2
fi

if (($# > 0)); then
  if [[ $# -ne 2 || "$1" != --log-file || -z "$2" ]]; then
    echo "usage: nix-store-output-smoke.sh [--log-file PATH]" >&2
    exit 2
  fi
  if [[ -z "${PA_DEPLOYMENT_DIR:-}" ]]; then
    echo "--log-file requires PA_DEPLOYMENT_DIR" >&2
    exit 2
  fi
  evidence_root=$(realpath -m -- "$PA_DEPLOYMENT_DIR/evidence")
  capture_log=$(realpath -m -- "$2")
  if [[ "$capture_log" != "$evidence_root/"* ]]; then
    echo "--log-file must be inside PA_DEPLOYMENT_DIR/evidence" >&2
    exit 2
  fi
  mkdir -p -- "$(dirname -- "$capture_log")"
  set +e
  bash "${BASH_SOURCE[0]}" 2>&1 | tee -- "$capture_log"
  capture_status=("${PIPESTATUS[@]}")
  set -e
  if ((capture_status[0] != 0)); then
    exit "${capture_status[0]}"
  fi
  exit "${capture_status[1]}"
fi

if [[ -n "$capture_fixture" ]]; then
  printf 'capture-fixture stdout status=%s\n' "$capture_fixture"
  printf 'capture-fixture stderr status=%s\n' "$capture_fixture" >&2
  if [[ "$capture_fixture" == failure ]]; then
    exit 23
  fi
  exit 0
fi

flake_ref='.'
repo_url="git+file://$PWD"
host_system=$(nix eval --raw --impure --expr builtins.currentSystem)
supported_systems=(x86_64-linux aarch64-linux)
# The base test needs no Pi input. Supply a locked consumer input explicitly
# to qualify managed launches and all four editor selections in addition.
variant_names=(base)
declare -A outputs=()
declare -A drv_paths=()
declare -A variant_vim=( [neither]=false [vim-only]=true [proper-only]=false [both]=true )
declare -A variant_proper=( [neither]=false [vim-only]=false [proper-only]=true [both]=true )
if [[ -n "${PA_TEST_PI_CUSTOM_FLAKE:-}" ]]; then
  # Exercise the recursive checkout used to validate editor sources in CI.
  flake_ref='.?submodules=1'
  repo_url+='?submodules=1'
  variant_names+=(neither vim-only proper-only both)
fi

constructor_expr() {
  local system=$1 variant=$2
  if [[ "$variant" == base ]]; then
    printf 'let flake = builtins.getFlake "%s"; in flake.lib.mkPaPlatform "%s" {}' "$repo_url" "$system"
    return
  fi
  printf 'let
    flake = builtins.getFlake "%s";
    pi = builtins.getFlake (builtins.getEnv "PA_TEST_PI_CUSTOM_FLAKE");
    system = "%s";
  in flake.lib.mkPaPlatformWithPi system {
    pi = pi.packages.${system}.pi-custom;
    node = pi.inputs.nixpkgs.legacyPackages.${system}.nodejs_24;
  } {
    enablePiVimMode = %s;
    enableProperBase = %s;
  }' "$repo_url" "$system" "${3:-${variant_vim[$variant]}}" "${4:-${variant_proper[$variant]}}"
}

for system in "${supported_systems[@]}"; do
  nix eval --json --impure --expr '
    let
      flake = builtins.getFlake "'"$repo_url"'";
      system = "'"$system"'";
      packages = flake.packages.${system};
      pkgs = flake.inputs.nixpkgs.legacyPackages.${system};
      overlay = flake.overlays.default pkgs pkgs;
      expected = (flake.lib.mkPaPlatform system {}).drvPath;
    in
      assert packages.pa-platform.drvPath == expected;
      assert packages.ppa.drvPath == expected;
      assert packages.default.drvPath == expected;
      assert !packages.ppa.selectedPiHostEnabled && packages.ppa.selectedPiPayload == null;
      assert flake.checks.${system}.unbundled-pi-selection-contract.drvPath != "";
      assert overlay.pa-platform.drvPath == expected;
      assert overlay.ppa.drvPath == expected;
      assert builtins.attrNames packages == [ "chrome-devtools-axi" "chrome-devtools-mcp" "default" "gh-axi" "lavish-axi" "pa-platform" "ppa" "quota-axi" ];
      assert builtins.attrNames overlay == [ "pa-platform" "ppa" ];
      true
  ' >/dev/null
  for variant in "${variant_names[@]}"; do
    expr=$(constructor_expr "$system" "$variant")
    drv_paths["$system/$variant"]=$(nix eval --raw --impure --expr "($expr).drvPath")
    if [[ "$system" != "$host_system" ]]; then
      nix build --impure --expr "$expr" --dry-run --no-link >/dev/null
    fi
  done
done

outputs[base]=$(nix build "$flake_ref#ppa" --no-link --print-out-paths)
test "${outputs[base]}" = "$(nix-store --query --outputs "${drv_paths[$host_system/base]}")"
if [[ -n "${PA_TEST_PI_CUSTOM_FLAKE:-}" ]]; then
  for invalid_expr in \
    "$(constructor_expr "$host_system" neither '"yes"' false)" \
    "$(constructor_expr "$host_system" neither false 1)"; do
    if nix eval --raw --impure --expr "($invalid_expr).drvPath" >/dev/null 2>&1; then
      echo "invalid plugin constructor input unexpectedly evaluated" >&2
      exit 1
    fi
  done
  # Reuse the exact evaluated derivations and let Nix schedule the builds.
  targets=()
  for variant in neither vim-only proper-only both; do
    targets+=("${drv_paths[$host_system/$variant]}^out")
  done
  nix build --no-link "${targets[@]}"
  for variant in neither vim-only proper-only both; do
    outputs[$variant]=$(nix-store --query --outputs "${drv_paths[$host_system/$variant]}")
  done
  if [[ $(printf '%s\n' "${outputs[@]}" | sort -u | wc -l) -ne 5 ]]; then
    echo "base and editor selections did not produce five distinct store outputs" >&2
    exit 1
  fi
fi

smoke_root=$(mktemp -d)
# Keep the operator's registry, config and Pi profile out of runtime tests.
export PA_AI_USAGE_HOME="$smoke_root/ai-usage"
export PA_REGISTRY_DB="$smoke_root/registry.db"
export PA_PLATFORM_CONFIG="$smoke_root/config" PA_PLATFORM_DATA="$smoke_root/data"
export PI_CODING_AGENT_DIR="$smoke_root/pi" PI_OFFLINE=1 PI_TELEMETRY=0 NO_COLOR=1
mkdir "$PA_AI_USAGE_HOME" "$PA_PLATFORM_CONFIG" "$PA_PLATFORM_DATA" "$PI_CODING_AGENT_DIR"
trap 'printf "nix-smoke temporary-evidence=%s\\n" "$smoke_root" >&2' EXIT
expected_pi_node=v24.22.2
mkdir "$smoke_root/empty-bin" "$smoke_root/conflicting-bin"
printf '#!/bin/sh\nprintf "executed\\n" > "%s"\nexit 87\n' "$smoke_root/path-pi-executed" > "$smoke_root/conflicting-bin/pi"
chmod +x "$smoke_root/conflicting-bin/pi"

for variant in "${variant_names[@]}"; do
  store_output=${outputs[$variant]}
  package_root="$store_output/share/pa-platform/packages/pi-pa"
  helper_path="$package_root/dist/pi-host-smoke.js"
  node22_addon="$store_output/share/pa-platform/native-addons/node-22/better_sqlite3.node"
  pi_addon="$store_output/share/pa-platform/native-addons/pi-node-24/better_sqlite3.node"

  # Closed inventories prove absence, including unadvertised stale wrappers,
  # package bodies and completions, in every native plugin variant.
  VARIANT="$variant" STORE_OUTPUT="$store_output" "$store_output/libexec/pa-platform-node" --input-type=module --eval '
    import assert from "node:assert/strict";
    import { readdirSync } from "node:fs";
    import { join } from "node:path";
    const root = process.env.STORE_OUTPUT;
    for (const [path, expected] of [
      ["bin", [...(process.env.VARIANT === "base" ? [] : [".ppa-selected-pi"]), "cpa", "cxpa", "pa-codex-hook", "pa-codex-statusline", "pa-run-model-candidates", "pa", "ppa", "treehouse"]],
      ["libexec", ["pa-passive-claude", "pa-platform-node"]],
      ["share/pa-platform/packages", ["claudecode-pa", "codex-pa", "pa-core", "pi-pa"]],
      ["share/fish/vendor_completions.d", ["pa-common.fish", "ppa.fish", "cpa.fish", "pa.fish"]],
    ]) assert.deepEqual(readdirSync(join(root, path)).sort(), expected.sort(), path);
  '
  if [[ "$variant" == base || "$variant" == neither ]]; then
    "$store_output/libexec/pa-platform-node" scripts/dev/check-ppa-api-boundary.mjs "$store_output/bin/ppa"
  fi
  # Exercise pinned dispatch and the hook definition outside the source tree.
  (
    cd "$smoke_root"
    export PA_PLATFORM_CONFIG="$smoke_root/config"
    export PA_PLATFORM_HOME="$smoke_root"
    export PATH="$smoke_root/empty-bin"
    "$store_output/bin/pa" run codex --help >/dev/null
    preview=$(PA_RUN_CONTEXT=1 "$store_output/bin/pa" run codex --auto --dry-run)
    [[ "$preview" == *"tui.status_line_provider="*"pa-task-status"* ]]
    [[ "$preview" == *"$store_output/share/pa-platform/packages/codex-pa/dist/statusline.js"* ]]
    native=$(PA_RUN_CONTEXT=0 "$store_output/bin/pa" run codex --dry-run)
    [[ "$native" != *"tui.status_line_provider="* ]]
    [[ "$preview" == *"codex --approve-for-me --no-daemon"* ]]
    [[ "$preview" != *"--approve-for-me"*"--approve-for-me"* ]]
    # Probe standalone behavior without inheriting a tracked caller's launch.
    hook_reply=$(unset PA_CODEX_LAUNCH PA_DEPLOYMENT_ID PA_DEPLOYMENT_DIR PA_TRACK_ONLY
      echo '{}' | "$store_output/bin/pa-codex-hook")
    [[ -z "$hook_reply" ]]
    "$store_output/libexec/pa-platform-node" -e '
      const { hooks } = require(process.argv[1] + "/share/pa-codex/hooks.json");
      const { mcpServers } = require(process.argv[1] + "/share/pa-codex/plugin/.mcp.json");
      require("node:assert/strict").equal(mcpServers["pa-task-status"].command, process.argv[1] + "/bin/pa-codex-statusline");
      for (const event of ["SessionStart", "PreToolUse"]) {
        require("node:assert/strict").equal(hooks[event][0].hooks[0].command, process.argv[1] + "/bin/pa-codex-hook");
      }
    ' "$store_output"
  )
  for command in "ppa status" "ppa --help"; do
    "$store_output/bin/${command%% *}" ${command#* } >/dev/null
  done
  for artifact in \
    "$package_root/package.json" \
    "$package_root/dist/diagnostics.js" \
    "$node22_addon" \
    "$store_output/share/fish/vendor_completions.d/ppa.fish" \
    "$store_output/share/fish/vendor_completions.d/cpa.fish" \
    "$store_output/share/fish/vendor_completions.d/pa.fish" \
    "$store_output/share/fish/vendor_completions.d/pa-common.fish"; do
    test -f "$artifact"
  done

  audit_dir="$smoke_root/$variant-shadow-audit"
  mkdir -m 700 "$audit_dir"
  PACKAGE_ROOT="$package_root" AUDIT_DIR="$audit_dir" VARIANT="$variant" \
    "$store_output/libexec/pa-platform-node" --input-type=module --eval '
      const { existsSync, readFileSync, statSync } = await import("node:fs");
      const { join } = await import("node:path");
      const diagnostics = await import(join(process.env.PACKAGE_ROOT, "dist/diagnostics.js"));
      const audit = new diagnostics.PiRedactionAudit(`d-nix-${process.env.VARIANT}`, process.env.AUDIT_DIR);
      const path = join(process.env.AUDIT_DIR, "pi-redaction-audit.jsonl");
      if (audit.observe("installed-no-match", "ordinary installed text") !== 0 || existsSync(path)) process.exit(1);
      const keyed = { authorization: "synthetic-installed-keyed-value" };
      const before = structuredClone(keyed);
      if (audit.observe("installed-create", keyed) !== 1 || JSON.stringify(keyed) !== JSON.stringify(before)) process.exit(1);
      if (!existsSync(path) || (statSync(path).mode & 0o777) !== 0o600) process.exit(1);
      const bearer = ["Bearer", "synthetic-installed-bearer-value"].join(" ");
      if (diagnostics.redactDiagnostic(bearer) !== bearer || audit.observe("installed-append", bearer) !== 1) process.exit(1);
      if ((statSync(path).mode & 0o777) !== 0o600) process.exit(1);
      const records = readFileSync(path, "utf8").trim().split("\n").map(JSON.parse);
      if (records.length !== 2 || records[0].schemaVersion !== 1 || records[0].surfaceId !== "installed-create" || records[0].ruleId !== "credential-named-key") process.exit(1);
      if (records[1].schemaVersion !== 1 || records[1].surfaceId !== "installed-append" || records[1].ruleId !== "bearer") process.exit(1);
    '

  node22_smoke=$(PA_REGISTRY_DB="$smoke_root/$variant-node22.db" ADDON_PATH="$node22_addon" \
    "$store_output/libexec/pa-platform-node" --input-type=module --eval \
    "const core = await import('$store_output/share/pa-platform/packages/pa-core/dist/index.js'); const native = core.verifyRegistryNativeAddon(process.env.ADDON_PATH); const statuses = core.queryDeploymentStatuses(); core.closeDb(); process.stdout.write(JSON.stringify({...native, registryQuery: 'queryDeploymentStatuses', queryRows: statuses.length, close: 'explicit'}));")

  if [[ "$variant" == base ]]; then
    NODE22_SMOKE="$node22_smoke" NODE22_ADDON="$node22_addon" \
      "$store_output/libexec/pa-platform-node" --input-type=module --eval '
        import assert from "node:assert/strict";
        const registry = JSON.parse(process.env.NODE22_SMOKE);
        assert.match(registry.node, /^v22\./);
        assert.ok(registry.modules);
        assert.equal(registry.addonPath, process.env.NODE22_ADDON);
        assert.equal(registry.registryQuery, "queryDeploymentStatuses");
        assert.equal(registry.queryRows, 0);
        assert.equal(registry.close, "explicit");
      '
    "$store_output/bin/ppa" registry list --json > "$smoke_root/registry.json"
    "$store_output/libexec/pa-platform-node" -e 'require("node:assert/strict").deepEqual(require(process.argv[1]), [])' "$smoke_root/registry.json"

    # Nix references miss embedded pnpm packages. Inspect both graphs and
    # the installed tree, including symlinks and the pnpm virtual store.
    nix-store --query --requisites "${drv_paths[$host_system/base]}" > "$smoke_root/build-inputs"
    nix path-info -rS "$store_output" > "$smoke_root/closure"
    if grep -E '/[a-z0-9]{32}-(pa-selected-pi|pi-(custom|coding-agent|monorepo|ai|tui|agent-core|vimmode)|proper-pi-extensions)(-|[[:space:]]|$)' \
        "$smoke_root/build-inputs" "$smoke_root/closure" >&2; then
      echo "Pi is still in the PA build or output closure" >&2
      exit 1
    fi
    find "$store_output" \( -name .ppa-selected-pi -o -name selected-pi -o -name selected-pi-launch.json \
      -o -name pi-node-24 -o -name pi-monorepo -o -name pi-custom -o -name pi-coding-agent \
      -o -name '@earendil-works+pi-*' -o -name '@mariozechner+pi-*' -o -path '*/@earendil-works/pi-*' \
      -o -path '*/@mariozechner/pi-*' -o -name pi-vimmode.js -o -name proper-base.js \
      -o -path '*/dist/pi-extension/index.js' -o -path '*/dist/pi-extension/vendor' \) -print > "$smoke_root/pi-files"
    if [[ -s "$smoke_root/pi-files" ]]; then
      cat "$smoke_root/pi-files" >&2
      exit 1
    fi
    # Neither an ambient binary nor an explicit tracked-run override may
    # replace the managed host or bypass missing tracking hooks.
    PATH="$smoke_root/conflicting-bin" PA_PPA_PI_BIN="$smoke_root/conflicting-bin/pi" \
      "$store_output/libexec/pa-platform-node" --input-type=module --eval '
        import assert from "node:assert/strict";
        import { spawnSync } from "node:child_process";
        for (const args of [["pi", "preflight"], ["pi", "smoke-tools"], ["run"]]) {
          const result = spawnSync(process.argv[1], args, { encoding: "utf8", timeout: 15000 });
          assert.ifError(result.error);
          assert.equal(result.status, 1, result.stderr);
          assert.equal(result.stdout, "");
          assert.match(result.stderr, /pi-custom/);
          assert.ok(result.stderr.length <= 2000);
          for (const label of ["Condition", "Source", "Reason", "Correction", "Resume Action"]) {
            assert.equal(result.stderr.split(label + ":").length, 2, result.stderr);
          }
        }
      ' "$store_output/bin/ppa"
    test ! -e "$smoke_root/path-pi-executed"
    printf 'nix-smoke base=%s aliases=2/2 registry=query/close private-pi=absent managed=refused\n' "$store_output" >&2
    continue
  fi

  expected_vim=${variant_vim[$variant]}
  expected_proper=${variant_proper[$variant]}
  test -f "$package_root/dist/pi-extension/index.js"
  test -f "$package_root/dist/pi-extension/vendor/provenance.json"
  test -f "$package_root/THIRD_PARTY_NOTICES.md"
  test -f "$helper_path"
  test -f "$store_output/share/pa-platform/scripts/pap-167-pi-retry-smoke.mjs"
  test -f "$pi_addon"
  PACKAGE_ROOT="$package_root" EXPECTED_VIM="$expected_vim" EXPECTED_PROPER="$expected_proper" \
    "$store_output/libexec/pa-platform-node" --input-type=module --eval '
      const { createHash } = await import("node:crypto");
      const { existsSync, readFileSync } = await import("node:fs");
      const { join } = await import("node:path");
      const root = process.env.PACKAGE_ROOT;
      const selected = [
        process.env.EXPECTED_VIM === "true" ? "pi-vimmode" : undefined,
        process.env.EXPECTED_PROPER === "true" ? "proper-base" : undefined,
      ].filter(Boolean);
      const reviewed = {
        "pi-vimmode": { version: "0.9.0", import: "#pi-pa-vimmode", target: "./dist/pi-extension/vendor/pi-vimmode.js", bundle: "pi-vimmode.js", commit: "52bd6ac5e905157ac46ec15c120b7d0cc61a62df", contentSha256: "40fba5841b53c042c3cb31c92c86a240d60c9674c37f2d69bb62e5ef6efc52c5", license: "MIT", licenseSha256: "4f0857fdc3d54e6adb6ec2c3602bd8e0e4bed2f83fb206e4522b987f55b9c74b" },
        "proper-base": { version: "0.5.0", import: "#pi-pa-proper-base", target: "./dist/pi-extension/vendor/proper-base.js", bundle: "proper-base.js", commit: "859feb321ec81d773beea379d28e21d0b7d0c8c0", contentSha256: "5150bed13e50a737679ed8ff4f6994b580f744a223c14a1798ec4f4d959b3065", license: "MIT", licenseSha256: "0db23616fd86ab7f86c95f97e24d2df974956fb16b9d8ca1e63a62d19d3278e4" },
      };
      const packageJson = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
      const provenance = JSON.parse(readFileSync(join(root, "dist/pi-extension/vendor/provenance.json"), "utf8"));
      const notices = readFileSync(join(root, "THIRD_PARTY_NOTICES.md"), "utf8");
      const imports = Object.fromEntries(selected.map((name) => [reviewed[name].import, reviewed[name].target]));
      if (JSON.stringify(packageJson.imports) !== JSON.stringify(imports)) process.exit(1);
      if (JSON.stringify(provenance.selectedSources) !== JSON.stringify(selected)) process.exit(1);
      if (JSON.stringify(provenance.sources.map(({ name }) => name)) !== JSON.stringify(selected)) process.exit(1);
      for (const [name, expected] of Object.entries(reviewed)) {
        const enabled = selected.includes(name);
        for (const relative of [
          `dist/pi-extension/vendor/${expected.bundle}`,
          `dist/pi-extension/vendor/${expected.bundle}.map`,
          `dist/pi-extension/vendor/licenses/${name}-LICENSE.txt`,
        ]) if (existsSync(join(root, relative)) !== enabled) process.exit(1);
        if (Object.hasOwn(packageJson.imports, expected.import) !== enabled) process.exit(1);
        if (notices.includes(`## ${name} ${expected.version}`) !== enabled) process.exit(1);
        const record = provenance.sources.find((source) => source.name === name);
        if (Boolean(record) !== enabled) process.exit(1);
        if (record && [record.commit, record.contentSha256, record.license, record.licenseSha256].join("|") !== [expected.commit, expected.contentSha256, expected.license, expected.licenseSha256].join("|")) process.exit(1);
        if (enabled) {
          const license = readFileSync(join(root, `dist/pi-extension/vendor/licenses/${name}-LICENSE.txt`));
          if (createHash("sha256").update(license).digest("hex") !== expected.licenseSha256) process.exit(1);
        }
      }
      if (selected.length === 0 && !notices.includes("no bundled reviewed editor plugins")) process.exit(1);
    '

  (
    cd "$package_root"
    if [[ "$expected_vim" == true ]]; then
      "$store_output/libexec/pa-platform-node" --input-type=module --eval 'const plugin = await import("#pi-pa-vimmode"); if (typeof plugin.default !== "function") process.exit(1);'
    fi
    if [[ "$expected_proper" == true ]]; then
      "$store_output/libexec/pa-platform-node" --input-type=module --eval 'import sharp from "sharp"; const plugin = await import("#pi-pa-proper-base"); if (typeof plugin.default !== "function" || sharp.versions.sharp !== "0.35.3") process.exit(1); const png = await sharp({ create: { width: 1, height: 1, channels: 4, background: "#00000000" } }).png().toBuffer(); if (png.byteLength === 0) process.exit(1);'
    fi
  )

  PA_TEST_PPA_ROOT="$store_output" "$store_output/libexec/pa-platform-node" --test scripts/dev/ppa-wrapper-environment.test.mjs >&2
  preflight=$(PATH="$smoke_root/empty-bin" "$store_output/bin/ppa" pi preflight)
  # This standalone probe is not part of the caller's foreground session.
  tool_smoke=$(unset PA_PI_EXECUTION_MODE; PATH="$smoke_root/conflicting-bin" "$store_output/bin/ppa" pi smoke-tools)
  test ! -e "$smoke_root/path-pi-executed"

  NODE22_SMOKE="$node22_smoke" PREFLIGHT="$preflight" TOOL_SMOKE="$tool_smoke" \
  NODE22_ADDON="$node22_addon" PI_ADDON="$pi_addon" HELPER_PATH="$helper_path" \
  EXPECTED_PI_NODE="$expected_pi_node" EXPECTED_VIM="$expected_vim" EXPECTED_PROPER="$expected_proper" \
  VARIANT="$variant" STORE_OUTPUT="$store_output" \
    "$store_output/libexec/pa-platform-node" --input-type=module --eval '
      const { existsSync } = await import("node:fs");
      const launch = (await import(`${process.env.STORE_OUTPUT}/share/pa-platform/packages/pi-pa/dist/selected-pi-launch.js`)).resolveSelectedPiLaunch();
      const node22 = JSON.parse(process.env.NODE22_SMOKE);
      const pi = JSON.parse(process.env.PREFLIGHT);
      const tools = JSON.parse(process.env.TOOL_SMOKE);
      const major = (version) => Number(/^v?(\d+)/.exec(version)?.[1]);
      if (major(node22.node) !== 22 || !node22.modules || node22.addonPath !== process.env.NODE22_ADDON || node22.registryQuery !== "queryDeploymentStatuses" || node22.close !== "explicit") process.exit(1);
      if (pi.node !== process.env.EXPECTED_PI_NODE || major(pi.node) !== 24 || !pi.modules || pi.addonPath !== process.env.PI_ADDON || pi.registryQuery !== "PRAGMA user_version" || pi.close !== "explicit") process.exit(1);
      if (!existsSync(process.env.HELPER_PATH) || pi.nodePath !== launch.nodeFile || tools.nodePath !== launch.nodeFile || tools.node !== pi.node || launch.addonFile !== pi.addonPath) process.exit(1);
      const expectedTools = ["read", "bash", "question", "todo", "pa_ticket", "pa_bulletin", "pa_registry", "pa_status"];
      if (JSON.stringify(tools.tools) !== JSON.stringify(expectedTools.map((name) => ({ name, status: "passed" })))) process.exit(1);
      const expectedFactories = [process.env.EXPECTED_VIM === "true" ? "pi-vimmode@0.9.0" : undefined, process.env.EXPECTED_PROPER === "true" ? "proper-base@0.5.0" : undefined].filter(Boolean);
      const expectedCommands = [
        ...(process.env.EXPECTED_VIM === "true" ? ["vimmode"] : []),
        ...(process.env.EXPECTED_PROPER === "true" ? ["fast-global", "__proper-restore-model", "clear", "__proper-cancel-prompt"] : []),
        "pa-context",
        "pa-git-context",
      ];
      if (JSON.stringify(tools.extension.factories) !== JSON.stringify(expectedFactories)) process.exit(1);
      if (JSON.stringify(tools.extension.commands) !== JSON.stringify(expectedCommands)) process.exit(1);
      for (const shortcut of ["alt+i", "alt+g"]) if (!tools.extension.shortcuts.includes(shortcut)) process.exit(1);
      for (const handler of ["tool_call", "agent_end", "session_shutdown"]) if (!tools.extension.handlers.includes(handler)) process.exit(1);
      if (tools.extension.guards.destructiveCommand !== "passed" || tools.extension.guards.sensitivePath !== "passed") process.exit(1);
      if (tools.extension.outputBounds.maxBytes !== 50 * 1024 || tools.extension.outputBounds.maxLines !== 2000 || tools.extension.outputBounds.status !== "passed") process.exit(1);
      if (JSON.stringify(tools.extension.todo) !== JSON.stringify({ registrations: 1, add: "passed", list: "passed", activeBranchRestore: "passed" })) process.exit(1);
      process.stderr.write(`runtime-smoke variant=${process.env.VARIANT} store=${process.env.STORE_OUTPUT} node22=${node22.node} abi22=${node22.modules} addon22=${node22.addonPath} node24=${pi.node} abi24=${pi.modules} pi-host=${pi.nodePath} addon24=${pi.addonPath} helper=${process.env.HELPER_PATH} registry=query/close tools=8/8 factories=${JSON.stringify(expectedFactories)} commands=${JSON.stringify(expectedCommands)}\n`);
    '

  ! grep -R -E '(sk-[A-Za-z0-9]{20,}|Bearer[[:space:]]+[A-Za-z0-9._-]{20,})' "$package_root"
  printf 'selection-smoke variant=%s store=%s node22-addon=%s pi-addon=%s helper=%s tools=8/8\n' \
    "$variant" "$store_output" "$node22_addon" "$pi_addon" "$helper_path" >&2
done

if [[ -z "${PA_TEST_PI_CUSTOM_FLAKE:-}" ]]; then
  echo "Managed Pi qualification requires PA_TEST_PI_CUSTOM_FLAKE and was not run." >&2
  printf '%s\n' "${outputs[base]}"
  exit 0
fi
selected_output=${outputs[both]}
actual_pi="$selected_output/bin/.ppa-selected-pi"
# Retain the installed teardown and caller-boundary regressions on the fresh
# both-enabled candidate, where the complete editor chain is also exercised.
regression_evidence="$smoke_root/installed-pi-teardown-regression.json"
PATH="$smoke_root/conflicting-bin" "$selected_output/bin/ppa" pi teardown-smoke \
  --regression --runs 20 --operations 250 --evidence "$regression_evidence" \
  >"$smoke_root/installed-pi-teardown-regression.stdout"
if [[ -n "${PAP176_INSTALLED_EVIDENCE:-}" ]]; then
  install -Dm600 "$regression_evidence" "$PAP176_INSTALLED_EVIDENCE"
fi
REGRESSION_EVIDENCE="$regression_evidence" STORE_OUTPUT="$selected_output" ACTUAL_PI="$actual_pi" \
PI_ADDON="$selected_output/share/pa-platform/native-addons/pi-node-24/better_sqlite3.node" EXPECTED_PI_NODE="$expected_pi_node" \
  "$selected_output/libexec/pa-platform-node" --input-type=module --eval '
    const { readFileSync } = await import("node:fs");
    const evidence = JSON.parse(readFileSync(process.env.REGRESSION_EVIDENCE, "utf8"));
    if (evidence.mode !== "regression" || evidence.storeOutput !== process.env.STORE_OUTPUT || evidence.ppa !== `${process.env.STORE_OUTPUT}/bin/ppa` || evidence.invokedByPpa !== true) process.exit(1);
    const launch = (await import(`${process.env.STORE_OUTPUT}/share/pa-platform/packages/pi-pa/dist/selected-pi-launch.js`)).resolveSelectedPiLaunch();
    if (!evidence.coordinator.node.startsWith("v22.") || evidence.piPath !== process.env.ACTUAL_PI || evidence.piNode !== launch.nodeFile || evidence.piVersion !== launch.piVersion) process.exit(1);
    if (evidence.addon !== process.env.PI_ADDON || evidence.addonVersion !== "13.0.3" || evidence.runs !== 20 || evidence.workload.operations !== 250 || evidence.cases.length !== 20) process.exit(1);
    for (const item of evidence.cases) {
      if (item.status !== 0 || item.signal !== null || item.processExit.code !== 0 || item.childTimeoutMs !== 30_000 || item.stdoutEvidence.node !== process.env.EXPECTED_PI_NODE || item.stdoutEvidence.addonPath !== process.env.PI_ADDON) process.exit(1);
      if (item.diagnostics.configuredSecretLeaks !== 0 || item.boundedStderr.length > 2_000 || (item.error?.length ?? 0) > 2_000 || Object.values(item.signatures).some(Boolean)) process.exit(1);
    }
  '
test ! -e "$smoke_root/path-pi-executed"
printf 'nix-smoke host=%s pi=%s pi-node=%s selections=4/4 evaluations=8/8 alias-systems=2/2 non-native-dry-runs=4/4 native-builds=4/4 artifacts=4/4 provenance=4/4 native-tools=32/32 teardown=20/20\n' "$host_system" "$actual_pi" "$expected_pi_node" >&2
for system in "${supported_systems[@]}"; do
  for variant in "${variant_names[@]}"; do
    printf 'nix-smoke drv system=%s variant=%s path=%s\n' "$system" "$variant" "${drv_paths[$system/$variant]}" >&2
  done
done
for variant in "${variant_names[@]}"; do
  printf 'nix-smoke output variant=%s path=%s\n' "$variant" "${outputs[$variant]}" >&2
done
printf '%s\n' "$selected_output"
