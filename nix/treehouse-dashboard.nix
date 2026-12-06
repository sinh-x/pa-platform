# Separate status provider. The release binary in treehouse.nix still owns
# launch, existing status callers, and every lease lifecycle operation.
{ lib, buildGoModule, fetchurl }:
buildGoModule {
  pname = "ppa-treehouse-dashboard";
  version = "3.1.3";
  src = fetchurl {
    name = "treehouse-v3.1.3-source.tar.gz";
    url = "https://codeload.github.com/kunchenguid/treehouse/tar.gz/20464a779bc30932d1dd4875886d916f4d4c28b3";
    hash = "sha256-pqHIrZQVmWaVDHYNWSDKts3h1FAFjVLvxqTz6prcSmI=";
  };
  vendorHash = "sha256-z8IndcHcZ6nLqhLtAYul3ppddpOA4AHGQWIlfYY/pfI=";
  patches = [ ./treehouse-dashboard.patch ];
  postPatch = ''
    cp ${./treehouse-dashboard}/dashboard_status*.go internal/pool/
  '';
  subPackages = [ "." ];
  ldflags = [ "-X main.version=v3.1.3" ];
  # Upstream Git/CLI fixture tests need an unrestricted scratch Git runtime.
  doCheck = false;
  postInstall = ''
    mv "$out/bin/treehouse" "$out/bin/treehouse-dashboard"
  '';
  meta = {
    description = "PPA's scoped Treehouse dashboard status provider";
    license = lib.licenses.mit;
    platforms = [ "x86_64-linux" "aarch64-linux" ];
  };
}
