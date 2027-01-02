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

flake_ref='.?submodules=1'
repo_url="git+file://$PWD?submodules=1"
host_system=$(nix eval --raw --impure --expr builtins.currentSystem)
supported_systems=(x86_64-linux aarch64-linux)
variant_names=(neither vim-only proper-only both)
declare -A variant_vim=( [neither]=false [vim-only]=true [proper-only]=false [both]=true )
declare -A variant_proper=( [neither]=false [vim-only]=false [proper-only]=true [both]=true )
declare -A outputs=()

constructor_expr() {
  local system=$1 vim=$2 proper=$3
  printf 'let flake = builtins.getFlake "%s"; in flake.lib.mkPaPlatform "%s" { enablePiVimMode = %s; enableProperBase = %s; }' \
    "$repo_url" "$system" "$vim" "$proper"
}

# Evaluate every supported-system/selection pair (8/8), and prove every
# supported alias and overlay package selects Vim only by default.
for system in "${supported_systems[@]}"; do
  for variant in "${variant_names[@]}"; do
    eval_expr=$(constructor_expr "$system" "${variant_vim[$variant]}" "${variant_proper[$variant]}")
    nix eval --raw --impure --expr "($eval_expr).drvPath" >/dev/null
  done
  nix eval --json --impure --expr '
    let
      flake = builtins.getFlake "'"$repo_url"'";
      system = "'"$system"'";
      packages = flake.packages.${system};
      pkgs = flake.inputs.nixpkgs.legacyPackages.${system};
      overlay = flake.overlays.default pkgs pkgs;
      expected = (flake.lib.mkPaPlatform system { enablePiVimMode = true; enableProperBase = false; }).drvPath;
    in
      assert packages.pa-platform.drvPath == expected;
      assert packages.ppa.drvPath == expected;
      assert packages.default.drvPath == expected;
      assert overlay.pa-platform.drvPath == expected;
      assert overlay.ppa.drvPath == expected;
      # Exact public inventories also prove that no extra runtime aliases survive.
      assert builtins.attrNames packages == [ "chrome-devtools-axi" "chrome-devtools-mcp" "default" "gh-axi" "lavish-axi" "pa-platform" "ppa" "quota-axi" ] ++ flake.inputs.nixpkgs.lib.optional (system == "x86_64-linux") "treehouse-observe";
      assert builtins.attrNames overlay == [ "pa-platform" "ppa" ];
      true
  ' >/dev/null
done

# Invalid constructor values must fail strictly.
for invalid_expr in \
  "$(constructor_expr "$host_system" '"yes"' false)" \
  "$(constructor_expr "$host_system" false 1)"; do
  if nix eval --raw --impure --expr "($invalid_expr).drvPath" >/dev/null 2>&1; then
    echo "invalid plugin constructor input unexpectedly evaluated" >&2
    exit 1
  fi
done

# Dry-run every non-native selection and retain exact derivation evidence.
declare -A drv_paths=()
for system in "${supported_systems[@]}"; do
  for variant in "${variant_names[@]}"; do
    expr=$(constructor_expr "$system" "${variant_vim[$variant]}" "${variant_proper[$variant]}")
    drv_paths["$system/$variant"]=$(nix eval --raw --impure --expr "($expr).drvPath")
    if [[ "$system" != "$host_system" ]]; then
      nix build --impure --expr "$expr" --dry-run --no-link >/dev/null 2>&1
    fi
  done
done

# Build all four native outputs. The default uses the supported ppa alias.
outputs[vim-only]=$(nix build "$flake_ref#ppa" --no-link --print-out-paths)
# Let the Nix scheduler build the remaining independent variants.
targets=()
for variant in neither proper-only both; do
  targets+=("${drv_paths[$host_system/$variant]}^out")
done
nix build --no-link "${targets[@]}"
for variant in neither proper-only both; do
  outputs[$variant]=$(nix-store --query --outputs "${drv_paths[$host_system/$variant]}")
done
if [[ $(printf '%s\n' "${outputs[@]}" | sort -u | wc -l) -ne 4 ]]; then
  echo "plugin selections did not produce four distinct store outputs" >&2
  exit 1
fi

smoke_root=$(mktemp -d)
# Packaged status/help must never initialize or migrate the operator registry.
export PA_AI_USAGE_HOME="$smoke_root/ai-usage"
export PA_REGISTRY_DB="$smoke_root/registry.db"
trap 'printf "nix-smoke temporary-evidence=%s\\n" "$smoke_root" >&2' EXIT
export HOME="$smoke_root/home" PI_CODING_AGENT_DIR="$smoke_root/pi"
export PA_PLATFORM_CONFIG="$smoke_root/config" PA_PLATFORM_DATA="$smoke_root/data"
export PI_OFFLINE=1 PI_TELEMETRY=0 PI_SKIP_VERSION_CHECK=1 NO_COLOR=1
mkdir "$HOME" "$PI_CODING_AGENT_DIR" "$PA_PLATFORM_CONFIG" "$PA_PLATFORM_DATA"
mkdir "$smoke_root/empty-bin" "$smoke_root/conflicting-bin"
# Tracked runs without --team load Rogue-One, which this package does not contain.
export PA_PLATFORM_TEAMS="$smoke_root/teams"
mkdir "$PA_PLATFORM_TEAMS"
cat > "$PA_PLATFORM_TEAMS/rogue-one.yaml" <<'SMOKE_TEAM'
name: rogue-one
description: Smoke fixture
objective: Test.
agents:
  - name: test
    role: Test
default_mode: test
deploy_modes:
  - id: test
    label: Test
SMOKE_TEAM
selected_output=${outputs[both]}
actual_pi=$(command -v pi) || { echo "The runtime smoke needs pi on PATH." >&2; exit 1; }
expected_pi_version=$("$actual_pi" --version)
# Only the system executable should satisfy the version probe. The first
# executable on PATH must win even when it reports a failure.
printf '#!/bin/sh\nprintf "%%s\\n" "$1" > "%s"\nexit 87\n' "$smoke_root/path-pi-args" > "$smoke_root/conflicting-bin/pi"
chmod +x "$smoke_root/conflicting-bin/pi"

for variant in "${variant_names[@]}"; do
  store_output=${outputs[$variant]}
  expected_vim=${variant_vim[$variant]}
  expected_proper=${variant_proper[$variant]}
  package_root="$store_output/share/pa-platform/packages/pi-pa"
  helper_path="$package_root/dist/pi-host-smoke.js"
  node22_addon="$store_output/share/pa-platform/native-addons/node-22/better_sqlite3.node"
  pi_addon="$store_output/share/pa-platform/native-addons/pi-node-24/better_sqlite3.node"

  # Closed inventories prove absence, including unadvertised stale wrappers,
  # package bodies and completions, in every native plugin variant.
  STORE_OUTPUT="$store_output" "$store_output/libexec/pa-platform-node" --input-type=module --eval '
    import assert from "node:assert/strict";
    import { readdirSync } from "node:fs";
    import { join } from "node:path";
    const root = process.env.STORE_OUTPUT;
    for (const [path, expected] of [
      ["bin", ["cpa", "cxpa", "pa-codex-hook", "pa-codex-statusline", "pa-run-model-candidates", "pa-agy", "pa", "ppa", "treehouse"]],
      ["libexec", ["pa-passive-claude", "pa-platform-node"]],
      ["share/pa-platform/packages", ["claudecode-pa", "codex-pa", "pa-core", "pi-pa"]],
      ["share/fish/vendor_completions.d", ["pa-common.fish", "ppa.fish", "cpa.fish", "pa.fish"]],
    ]) assert.deepEqual(readdirSync(join(root, path)).sort(), expected.sort(), path);
  '
  test ! -e "$store_output/share/pa-platform/selected-pi"
  test ! -e "$package_root/dist/selected-pi-launch.json"
  if [[ "$variant" == vim-only ]]; then
    nix-store --query --requisites "${drv_paths[$host_system/$variant]}" > "$smoke_root/build-inputs"
    nix path-info -rS "$store_output" > "$smoke_root/closure"
    if grep -E '/[a-z0-9]{32}-(pa-selected-pi|pi-coding-agent|pi-monorepo)(-|[[:space:]]|$)' \
        "$smoke_root/build-inputs" "$smoke_root/closure" >&2; then
      echo "The PA package still depends on a Pi executable." >&2
      exit 1
    fi
    PATH="$smoke_root/empty-bin" "$store_output/bin/ppa" registry list --json > "$smoke_root/registry.json"
    "$store_output/libexec/pa-platform-node" -e 'require("node:assert/strict").deepEqual(require(process.argv[1]), [])' "$smoke_root/registry.json"
    for search_path in "$smoke_root/empty-bin" "$smoke_root/conflicting-bin:$PATH"; do
      if PATH="$search_path" "$store_output/bin/ppa" pi preflight > "$smoke_root/probe.out" 2> "$smoke_root/probe.err"; then
        echo "PPA ran without a working pi on PATH." >&2
        exit 1
      else
        test "$?" -eq 1
      fi
      test ! -s "$smoke_root/probe.out"
      grep -qi 'pi' "$smoke_root/probe.err"
    done
    test "$(cat "$smoke_root/path-pi-args")" = --version
    preview=$(unset PA_PPA_PI_BIN; "$store_output/bin/pa" run pi --dry-run)
    # No hook release is selected here. The hook trials check both extensions.
    [[ "$preview" == *"pi --session-id "* && "$preview" != *"--extension"* ]]
  fi
  if [[ "$variant" == neither ]]; then
    "$store_output/libexec/pa-platform-node" scripts/dev/check-ppa-api-boundary.mjs "$store_output/bin/ppa"
  fi
  # The Antigravity model list: every case on the default output, one positive case on the others.
  # The default output also leaves the private demo launcher $smoke_root/pap511-preview.
  if [[ "$variant" == vim-only ]]; then
    bash scripts/dev/agy-catalog-demo.sh check "$store_output" "$smoke_root"
  else
    mkdir "$smoke_root/$variant-catalog"
    bash scripts/dev/agy-catalog-demo.sh short "$store_output" "$smoke_root/$variant-catalog"
  fi
  # Exercise pinned dispatch and the hook definition outside the source tree.
  (
    cd "$smoke_root"
    # This disposable agy checks the packaged wrappers, not native permission behavior.
    agy_bin="$smoke_root/$variant-agy"
    mkdir "$agy_bin"
    printf '#!%s\n' "$store_output/libexec/pa-platform-node" > "$agy_bin/agy"
    cat >> "$agy_bin/agy" <<'FAKE_AGY'
const fs = require("node:fs"), dir = require("node:path").dirname(process.argv[1]), args = process.argv.slice(2);
fs.appendFileSync(dir + "/calls", (args.length > 1 ? args.slice(0, -1) : args).join(" ") + "\n");
if (args[0] === "models") {
  const ids = ["gemini-pro-orchestrator", "gemini-pro-orchestrator-neon"];
  for (const family of ["4-neon", "4-carbon", "4-hydrogen", "helium"]) for (const level of ["low", "medium", "high", "xhigh"])
    if (family !== "4-carbon" || level !== "xhigh") ids.push(`gemini-${family}-${level}`);
  process.stdout.write(ids.map(id => id + "\tName\n").join(""));
} else if (args[0] === "--help") {
  process.stderr.write("Usage of agy:\n" +
    "  --dangerously-skip-permissions  Auto-approve all tool permission requests without prompting\n" +
    (fs.existsSync(dir + "/old") ? "" : "  --no-server                     Run with an embedded language server instead of attaching to or starting a shared server\n") +
    "\nAvailable subcommands:\n  models  List available models\n");
}
FAKE_AGY
    printf '#!/bin/sh\n[ ! -e "%s/change" ] || echo >> "%s/agy"\nexit 128\n' "$agy_bin" "$agy_bin" > "$agy_bin/git"
    chmod 700 "$agy_bin/agy" "$agy_bin/git"
    export PA_PLATFORM_CONFIG="$smoke_root/config"
    export PA_PLATFORM_HOME="$smoke_root"
    export PATH="$smoke_root/empty-bin"
    agy_help=$("$store_output/bin/pa-agy" --help)
    [[ "$agy_help" == "$("$store_output/bin/pa" run agy --help)" ]]
    [[ "$agy_help" == *"PA hooks are absent."* && "$agy_help" == *"--tracking-only"* ]]
    [[ "$agy_help" == *"--dangerously-skip-permissions"* && "$agy_help" == *"PA does not check isolation."* ]]
    for agy_mode in foreground headless; do
      agy_args=()
      [[ "$agy_mode" != headless ]] || agy_args+=(--headless --objective test)
      if NO_COLOR=1 "$store_output/bin/pa-agy" "${agy_args[@]}" > "$smoke_root/agy.out" 2> "$smoke_root/agy.err"; then
        exit 1
      else
        [[ $? == 1 ]]
      fi
      [[ ! -s "$smoke_root/agy.out" && $(< "$smoke_root/agy.err") == *"Model inventory"* ]]
    done
    for agy_selector in --dry-run --tracking-only; do
      if NO_COLOR=1 "$store_output/bin/pa-agy" "$agy_selector" > "$smoke_root/agy.out" 2> "$smoke_root/agy.err"; then
        exit 1
      else
        [[ $? == 1 ]]
      fi
      [[ ! -s "$smoke_root/agy.out" && $(< "$smoke_root/agy.err") == *"Model inventory"* ]]
    done
    (
      # A caller from another PA build exports a SQLite addon that this output may not load.
      unset PA_SQLITE_NATIVE_BINDING PA_TICKET_ID
      # These runs are real records. Later checks need an empty shared registry.
      export PATH="$agy_bin" PA_REGISTRY_DB="$agy_bin/registry.db" PA_AI_USAGE_HOME="$agy_bin/ai-usage"
      skip=--dangerously-skip-permissions
      skip_argv="--model gemini-4-neon-medium $skip --no-server"
      warning="All tool permission requests will be auto-approved if agy honors this flag."
      for refused in "$skip=true" "$skip $skip" "$skip --no-server" "$skip -- -p"; do
        # shellcheck disable=SC2086
        if "$store_output/bin/pa-agy" $refused > "$smoke_root/agy.out" 2> "$smoke_root/agy.err"; then exit 1; fi
        [[ ! -s "$smoke_root/agy.out" && $(< "$smoke_root/agy.err") == *"Option check"* && ! -e "$agy_bin/calls" ]]
      done
      agy_preview=$("$store_output/bin/pa-agy" --dry-run "$skip")
      [[ "$agy_preview" == "$("$store_output/bin/pa" run agy --dry-run "$skip")" ]]
      [[ "$agy_preview" == *"Proposed command: agy $skip_argv -i <private prompt>"* && "$agy_preview" == *"$warning"* ]]
      : > "$agy_bin/calls"
      "$store_output/bin/pa-agy" "$skip" --objective test > "$smoke_root/agy.out" 2> "$smoke_root/agy.err"
      [[ $(< "$smoke_root/agy.err") == *"$warning"*"Started agy tracking for d-"*"partial outcome"* ]]
      [[ $(< "$agy_bin/calls") == $'models\n--help\n'"$skip_argv -i" ]]
      : > "$agy_bin/calls"
      "$store_output/bin/pa" run agy --headless "$skip" --objective test > "$smoke_root/agy.out" 2> "$smoke_root/agy.err"
      [[ $(< "$smoke_root/agy.err") == *"$warning"* && $(< "$smoke_root/agy.out") =~ background\ for\ (d-[a-f0-9]{6}) ]]
      agy_id=${BASH_REMATCH[1]}
      agy_status=$("$store_output/bin/pa" status --wait "$agy_id")
      [[ "$agy_status" == *partial* ]]
      [[ $(< "$agy_bin/calls") == $'models\n--help\n'"$skip_argv -p" ]]
      : > "$agy_bin/calls"
      "$store_output/bin/pa-agy" --objective test > "$smoke_root/agy.out" 2> "$smoke_root/agy.err"
      [[ $(< "$agy_bin/calls") == $'models\n--model gemini-4-neon-medium -i' && $(< "$smoke_root/agy.err") != *"$warning"* ]]
      # Preparation calls git between the support check and the start. Change agy at that moment.
      : > "$agy_bin/change"
      for agy_wrapper in "pa-agy" "pa run agy --headless"; do
        : > "$agy_bin/calls"
        agy_code=0
        # shellcheck disable=SC2086
        "$store_output/bin/"$agy_wrapper "$skip" --objective test > "$smoke_root/agy.out" 2> "$smoke_root/agy.err" || agy_code=$?
        [[ $agy_code == $([[ $agy_wrapper == pa-agy ]] && echo 127 || echo 1) && ! -s "$smoke_root/agy.out" && $(< "$agy_bin/calls") == $'models\n--help' ]]
        [[ $(< "$smoke_root/agy.err") == *"agy session did not start."*"did not start a native session for d-"*"executable changed after PA checked it"* ]]
      done
      : > "$agy_bin/old"
      if "$store_output/bin/pa-agy" "$skip" --objective test > "$smoke_root/agy.out" 2> "$smoke_root/agy.err"; then exit 1; fi
      [[ ! -s "$smoke_root/agy.out" && $(< "$smoke_root/agy.err") == *"does not list --no-server"* ]]
    )
    "$store_output/bin/pa" run codex --help >/dev/null
    preview=$(PA_RUN_CONTEXT=1 "$store_output/bin/pa" run codex --auto --dry-run)
    # This package selects no hook release, so it must add no footer. The hook
    # trials below check the footer of the same package with a release.
    [[ "$preview" != *"tui.status_line_provider="* && "$preview" != *"mcp_servers."* ]]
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
    "$package_root/dist/pi-extension/index.js" \
    "$package_root/dist/pi-extension/vendor/provenance.json" \
    "$package_root/THIRD_PARTY_NOTICES.md" \
    "$helper_path" \
    "$store_output/share/pa-platform/scripts/pap-167-pi-retry-smoke.mjs" \
    "$node22_addon" \
    "$pi_addon" \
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

  node22_smoke=$(PA_REGISTRY_DB="$smoke_root/$variant-node22.db" ADDON_PATH="$node22_addon" \
    "$store_output/libexec/pa-platform-node" --input-type=module --eval \
    "const core = await import('$store_output/share/pa-platform/packages/pa-core/dist/index.js'); const native = core.verifyRegistryNativeAddon(process.env.ADDON_PATH); const statuses = core.queryDeploymentStatuses(); core.closeDb(); process.stdout.write(JSON.stringify({...native, registryQuery: 'queryDeploymentStatuses', queryRows: statuses.length, close: 'explicit'}));")
  preflight=$("$store_output/bin/ppa" pi preflight)
  tool_smoke=$(unset PA_PI_EXECUTION_MODE; "$store_output/bin/ppa" pi smoke-tools)
  pi_node=$("$store_output/libexec/pa-platform-node" -e 'process.stdout.write(JSON.parse(process.argv[1]).nodePath)' "$preflight")
  expected_pi_node=$("$pi_node" --version)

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
      if (launch !== undefined || !existsSync(process.env.HELPER_PATH) || !existsSync(pi.nodePath) || tools.nodePath !== pi.nodePath || tools.node !== pi.node) process.exit(1);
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

# Retain the installed teardown and caller-boundary regressions on the fresh
# both-enabled candidate, where the complete editor chain is also exercised.
regression_evidence="$smoke_root/installed-pi-teardown-regression.json"
"$selected_output/bin/ppa" pi teardown-smoke \
  --regression --runs 20 --operations 250 --evidence "$regression_evidence" \
  >"$smoke_root/installed-pi-teardown-regression.stdout"
if [[ -n "${PAP176_INSTALLED_EVIDENCE:-}" ]]; then
  install -Dm600 "$regression_evidence" "$PAP176_INSTALLED_EVIDENCE"
fi
REGRESSION_EVIDENCE="$regression_evidence" STORE_OUTPUT="$selected_output" ACTUAL_PI="$actual_pi" PI_NODE="$pi_node" PI_VERSION="$expected_pi_version" \
PI_ADDON="$selected_output/share/pa-platform/native-addons/pi-node-24/better_sqlite3.node" EXPECTED_PI_NODE="$expected_pi_node" \
  "$selected_output/libexec/pa-platform-node" --input-type=module --eval '
    const { readFileSync } = await import("node:fs");
    const { realpathSync } = await import("node:fs");
    const evidence = JSON.parse(readFileSync(process.env.REGRESSION_EVIDENCE, "utf8"));
    if (evidence.mode !== "regression" || evidence.storeOutput !== process.env.STORE_OUTPUT || evidence.ppa !== `${process.env.STORE_OUTPUT}/bin/ppa` || evidence.invokedByPpa !== true) process.exit(1);
    const launch = (await import(`${process.env.STORE_OUTPUT}/share/pa-platform/packages/pi-pa/dist/selected-pi-launch.js`)).resolveSelectedPiLaunch();
    if (!evidence.coordinator.node.startsWith("v22.") || launch !== undefined || realpathSync(evidence.piPath) !== realpathSync(process.env.ACTUAL_PI) || evidence.piNode !== process.env.PI_NODE || evidence.piVersion !== process.env.PI_VERSION) process.exit(1);
    if (evidence.addon !== process.env.PI_ADDON || evidence.addonVersion !== "13.0.3" || evidence.runs !== 20 || evidence.workload.operations !== 250 || evidence.cases.length !== 20) process.exit(1);
    for (const item of evidence.cases) {
      if (item.status !== 0 || item.signal !== null || item.processExit.code !== 0 || item.childTimeoutMs !== 30_000 || item.stdoutEvidence.node !== process.env.EXPECTED_PI_NODE || item.stdoutEvidence.addonPath !== process.env.PI_ADDON) process.exit(1);
      if (item.diagnostics.configuredSecretLeaks !== 0 || item.boundedStderr.length > 2_000 || (item.error?.length ?? 0) > 2_000 || Object.values(item.signatures).some(Boolean)) process.exit(1);
    }
  '

printf 'nix-smoke host=%s pi=%s pi-node=%s selections=4/4 evaluations=8/8 alias-systems=2/2 invalid-values=2/2 non-native-dry-runs=4/4 native-builds=4/4 artifacts=4/4 provenance=4/4 native-tools=32/32 teardown=20/20\n' "$host_system" "$actual_pi" "$expected_pi_node" >&2
for system in "${supported_systems[@]}"; do
  for variant in "${variant_names[@]}"; do
    printf 'nix-smoke drv system=%s variant=%s path=%s\n' "$system" "$variant" "${drv_paths[$system/$variant]}" >&2
  done
done
for variant in "${variant_names[@]}"; do
  printf 'nix-smoke output variant=%s path=%s\n' "$variant" "${outputs[$variant]}" >&2
done

# The approved PAPC archive is a release input, not a repository file. With it,
# try the hooks on all four packages. Without it, claim nothing about them.
if [[ -n "${PAP463_D02_ARCHIVE:-}" ]]; then
  hook_receipt=${PAP463_HOOK_RECEIPT:-$smoke_root/hook-receipt.json}
  node scripts/release/hook-receipt.mjs --archive "$PAP463_D02_ARCHIVE" --work "$smoke_root/hooks" --evidence "$hook_receipt"
  node scripts/release/hook-receipt.mjs --verify "$hook_receipt" >&2
else
  printf 'hook-smoke closures=0/4 status=not-run reason=PAP463_D02_ARCHIVE-is-not-set\n' >&2
fi
printf '%s\n' "$selected_output"
