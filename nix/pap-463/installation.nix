# Bind one built PA package to an installation-owned release authority. The
# code stays the same. Only the location file and the package's own store path
# change, so a later PAPC release needs no PA build.
{ pkgs, package, authority, purpose }:
let
  absolute = builtins.isString authority && builtins.match "/[^\n\"'\\\\ ]+" authority != null
    && !(pkgs.lib.hasPrefix builtins.storeDir authority);
in
if !absolute then throw "hookInstallation.authority must be an absolute path outside the Nix store."
else if !(builtins.elem purpose [ "installation" "isolated-trial" ]) then
  throw "hookInstallation.purpose must be installation or isolated-trial."
else pkgs.runCommand package.name {
  inherit (package) pname version meta passthru;
  # A leftover reference would run code from the unbound package.
  disallowedReferences = [ package ];
  location = builtins.toJSON { schema = "pa-hook-location/v1"; inherit authority purpose; };
  passAsFile = [ "location" ];
} ''
  cp -r --no-preserve=ownership ${package} $out
  chmod -R u+w $out
  export LC_ALL=C
  # Both store paths have the same length, so this is safe in binary files.
  test "$(printf %s ${package} | wc -c)" = "$(printf %s $out | wc -c)"
  grep -rlZF ${package} $out | xargs -0 -r sed -i "s|${package}|$out|g"
  find $out -type l -lname '${package}*' -print0 | while IFS= read -r -d "" link; do
    target=$(readlink "$link")
    ln -sfn "$out''${target#${package}}" "$link"
  done
  cp $locationPath $out/share/pa-platform/packages/pa-core/dist/tracked-hooks/installation.json
''
