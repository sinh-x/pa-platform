# Private observation only. The release binary still owns the lease lifecycle.
{ lib, buildGoModule, fetchurl }:
buildGoModule {
  pname = "treehouse-observe";
  version = "3.1.8";
  src = fetchurl {
    name = "treehouse-v3.1.8-source.tar.gz";
    url = "https://codeload.github.com/kunchenguid/treehouse/tar.gz/f168807c583ec3afaec7635806b3688d5530e945";
    hash = "sha256-fAR9nipnLKSsv45L+83okt+3AX3wjEBLOIZY1Evqkok=";
  };
  vendorHash = "sha256-z8IndcHcZ6nLqhLtAYul3ppddpOA4AHGQWIlfYY/pfI=";

  # buildGoModule normally inherits postPatch in its networked module fetch.
  # Keep that derivation public-only and add PA code in the offline build.
  overrideModAttrs = _: _: { postPatch = ""; };
  postPatch = ''
    mkdir cmd/treehouse-observe
    cp ${./treehouse-observe}/main.go cmd/treehouse-observe/
    cp ${./treehouse-observe}/{observe,observe_linux}.go internal/pool/
  '';
  env.CGO_ENABLED = "0";
  subPackages = [ "cmd/treehouse-observe" ];
  # The isolated driver runs the observer tests with a dedicated binary.
  doCheck = false;
  postInstall = ''
    test -x "$out/bin/treehouse-observe"
  '';
  meta = {
    description = "Private read-only Treehouse observer for PA";
    license = lib.licenses.mit;
    platforms = [ "x86_64-linux" ];
  };
}
