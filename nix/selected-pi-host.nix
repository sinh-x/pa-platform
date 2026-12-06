# PAP-356/PAP-358: exact packaging inputs, not a runtime read grant.
# The caller supplies only the separately pinned host package set from flake.nix;
# no runtime environment or model argument can select these records.
{ pkgs }:
assert pkgs.pi-coding-agent.version == "1.6.0";
assert pkgs.nodejs_24.version == "24.22.2";
{
  pi = pkgs.pi-coding-agent;
  node = pkgs.nodejs_24;
  enabled = false;
  # Observed document layout only; CLI payload/lifecycle must be qualified before
  # a bootstrap is wired. These strings never authorize file access themselves.
  packageRelativeRoot = "lib/node_modules/pi-monorepo";
  documentRelativeRoots = [ "README.md" "docs" "examples" ];
}
