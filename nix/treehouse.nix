# Pinned Treehouse release used by both PA launchers and the packaged shell command.
{ lib, stdenv, fetchurl, autoPatchelfHook }:
let
  version = "3.1.8";
  releases = {
    x86_64-linux = { arch = "amd64"; hash = "sha256-vWIn2Qm6gEYmOuXU4HLMvPQwEMrJ1yibEmISZRDt/u0="; };
    aarch64-linux = { arch = "arm64"; hash = "sha256-PRwCyKsTBJcJrOZr5R2Zty/nttC3PQ0O/ZDyJuGqh9E="; };
  };
  release = releases.${stdenv.hostPlatform.system};
in stdenv.mkDerivation {
  pname = "ppa-treehouse";
  inherit version;
  src = fetchurl {
    url = "https://github.com/kunchenguid/treehouse/releases/download/v${version}/treehouse-v${version}-linux-${release.arch}.tar.gz";
    inherit (release) hash;
  };
  sourceRoot = ".";
  dontBuild = true;
  nativeBuildInputs = [ autoPatchelfHook ];
  buildInputs = [ stdenv.cc.cc.lib ];
  installPhase = ''
    runHook preInstall
    install -Dm755 treehouse "$out/bin/treehouse"
    runHook postInstall
  '';
  doInstallCheck = true;
  installCheckPhase = ''
    test "$("$out/bin/treehouse" --version)" = "v${version}"
  '';
  meta = {
    description = "Pinned Treehouse runtime for PA";
    homepage = "https://github.com/kunchenguid/treehouse";
    license = lib.licenses.mit;
    platforms = builtins.attrNames releases;
  };
}
