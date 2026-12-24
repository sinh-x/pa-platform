# The approved PAPC runtime as an immutable store path. The archive is a build
# input supplied by the release owner. Its bytes, file set and modes must match
# the independent list. Building it neither selects nor approves a release.
{ pkgs, archive, manifest ? ./papc-d02.json }:
let
  approved = builtins.fromJSON (builtins.readFile manifest);
  sums = pkgs.writeText "papc-hooks.sha256" (pkgs.lib.concatMapStrings
    (item: "${item.sha256}  ${item.path}\n") approved.members);
  names = pkgs.writeText "papc-hooks.names" (pkgs.lib.concatMapStrings
    (item: "${item.path}\n") (builtins.sort (a: b: a.path < b.path) approved.members));
in
pkgs.runCommand "papc-hooks-${builtins.substring 0 12 approved.commit}" { } ''
  echo "${approved.archive}  ${archive}" | sha256sum --check --status
  mkdir $out
  tar -xf ${archive} -C $out
  cd $out
  sha256sum --check --strict --quiet ${sums}
  find . ! -type d -printf '%P\n' | LC_ALL=C sort | cmp - ${names}
  test -z "$(find . ! -type d ! -type f)"
''
