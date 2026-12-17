# Installer-supplied immutable inputs. Runtime validation and independent
# qualification remain required even for a matching package name and version.
{ system, pi, node }:
assert pi.type == "derivation" && node.type == "derivation";
assert pi.system == system && node.system == system;
assert pi.pname == "pi-custom" && pi.version == "1.6.0";
assert node.version == "24.22.2";
{
  inherit pi node;
  enabled = false;
  packageRelativeRoot = "lib/node_modules/pi-monorepo";
  documentRelativeRoots = [ "README.md" "docs" "examples" ];
}
