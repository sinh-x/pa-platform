# Evaluation and generated-unit coverage; no PA process is started.
{ self, nixpkgs, pkgs, system }:
let
  inherit (pkgs) lib;
  dashboardModule = self.nixosModules.ppa-session-dashboard;
  apiModule = self.nixosModules.pa-server;
  # The check need not build the application. Check the real default separately.
  fixturePackage = pkgs.writeShellScriptBin "ppa" "exit 99";
  apiPackage = pkgs.writeShellScriptBin "pa-core" "exit 99";
  base = {
    system.stateVersion = "26.05";
    boot.loader.grub.enable = false;
    fileSystems."/" = { device = "none"; fsType = "tmpfs"; };
    users.users.alice = { isNormalUser = true; home = "/home/alice"; };
  };
  evaluate = modules: (nixpkgs.lib.nixosSystem {
    inherit system;
    modules = [ base ] ++ modules;
  }).config;
  dashboard = overrides: {
    services.ppa-session-dashboard = {
      enable = true;
      user = "alice";
      package = fixturePackage;
    } // overrides;
  };
  api = {
    services.pa-server = { enable = true; user = "alice"; package = apiPackage; };
  };
  baseline = evaluate [];
  packageOnly = evaluate [ { environment.systemPackages = [ fixturePackage ]; } ];
  disabled = evaluate [ dashboardModule ];
  apiOnly = evaluate [ self.nixosModules.default api ];
  apiWithDisabledDashboard = evaluate [ apiModule api dashboardModule { services.ppa-session-dashboard.port = 9848; } ];
  configured = overrides: extra: evaluate [ dashboardModule (dashboard overrides) extra ];
  enabled = configured {} {};
  custom = configured { port = 18787; } { users.users.alice.home = lib.mkForce "/srv/pa-user"; };
  spacedHome = configured {} { users.users.alice.home = lib.mkForce "/srv/PA 100%/alice"; };
  both = evaluate [ apiModule api dashboardModule (dashboard {}) ];
  equalPorts = evaluate [ apiModule api dashboardModule (dashboard { port = 9848; }) ];
  disabledApi = evaluate [ apiModule dashboardModule (dashboard { port = 9848; }) ];
  dashboardUnit = cfg: cfg.systemd.units."ppa-session-dashboard.service".text;
  apiUnit = cfg: cfg.systemd.units."pa-server.service".text;
  service = enabled.systemd.services.ppa-session-dashboard;
  unit = dashboardUnit enabled;
  command = port: "${fixturePackage}/bin/ppa sessions dashboard --port ${toString port}";
  failures = cfg: map (a: a.message) (builtins.filter (a: !a.assertion) cfg.assertions);
  dashboardFailures = cfg: builtins.filter (lib.hasPrefix "services.ppa-session-dashboard.") (failures cfg);
  rejectsAccount = overrides: extra: dashboardFailures (configured overrides extra) != [];
  rejects = value: !(builtins.tryEval (builtins.deepSeq value true)).success;
  noDashboard = cfg: !(cfg.systemd.services ? ppa-session-dashboard)
    && !(cfg.systemd.units ? "ppa-session-dashboard.service")
    && !(cfg.systemd.user.services ? ppa-session-dashboard);
  cases = {
    testPackageOnlyInert = { expr = noDashboard packageOnly; expected = true; };
    testDisabledByDefault = { expr = disabled.services.ppa-session-dashboard.enable; expected = false; };
    testImportOnlyInert = { expr = noDashboard disabled; expected = true; };
    testLegacyApiOnlyInert = { expr = noDashboard apiOnly && noDashboard apiWithDisabledDashboard; expected = true; };
    testDisabledAndBothLeaveApiUnitUnchanged = {
      expr = [ (apiUnit apiWithDisabledDashboard) (apiUnit both) ];
      expected = [ (apiUnit apiOnly) (apiUnit apiOnly) ];
    };
    testDashboardOnly = { expr = !(enabled.systemd.services ? pa-server) && failures enabled == []; expected = true; };
    testBothEnabled = { expr = failures both == [] && dashboardUnit both == unit; expected = true; };
    testEqualPortsFailOnlyWhenBothEnabled = {
      expr = map (cfg: builtins.length (failures cfg)) [ equalPorts disabledApi apiWithDisabledDashboard ];
      expected = [ 1 0 0 ];
    };
    testNoAccountGroupOrFirewallChanges = {
      expr = map (cfg: [ cfg.users.users cfg.users.groups cfg.networking.firewall ]) [ disabled enabled both ];
      expected = lib.replicate 3 [ baseline.users.users baseline.users.groups baseline.networking.firewall ];
    };
    testDefaultPackage = {
      expr = disabled.services.ppa-session-dashboard.package.drvPath;
      expected = self.packages.${system}.pa-platform.drvPath;
    };
    testDefaultPort = { expr = enabled.services.ppa-session-dashboard.port; expected = 8787; };
    testPortOverride = { expr = custom.systemd.services.ppa-session-dashboard.serviceConfig.ExecStart; expected = command 18787; };
    testPortBounds = {
      expr = map (port: (configured { inherit port; } {}).services.ppa-session-dashboard.port) [ 1024 65535 ];
      expected = [ 1024 65535 ];
    };
    testRejectInvalidPorts = {
      expr = builtins.all (port: rejects (configured { inherit port; } {}).services.ppa-session-dashboard.port)
        [ 1023 0 (-1) 65536 "8787" 8787.5 null true ];
      expected = true;
    };
    testRejectInvalidUsers = {
      expr = builtins.all (user: rejectsAccount { inherit user; } {}) [ null "" "missing" "root" ];
      expected = true;
    };
    testRejectUidZero = { expr = rejectsAccount {} { users.users.alice.uid = 0; }; expected = true; };
    testRejectNumericUser = {
      expr = rejectsAccount { user = "123"; } { users.users."123" = { isNormalUser = true; home = "/home/test"; }; };
      expected = true;
    };
    testRejectMismatchedUserKey = { expr = rejectsAccount {} { users.users.alice.name = "alias"; }; expected = true; };
    testRejectInvalidHome = {
      expr = builtins.all (home: rejectsAccount {} { users.users.alice.home = lib.mkForce home; })
        [ "/" "/var/empty" "/var/./empty/" "/srv/../" ];
      expected = true;
    };
    testRejectInvalidHomeType = {
      expr = builtins.all (home: rejects
        (configured {} { users.users.alice.home = lib.mkForce home; }).users.users.alice.home) [ "relative" "" "/srv/bad\npath" ];
      expected = true;
    };
    testAccountAndHome = {
      expr = with service; [ serviceConfig.User environment.HOME serviceConfig.WorkingDirectory unitConfig.RequiresMountsFor ];
      expected = [ "alice" "/home/alice" "/home/alice" [ "/home/alice" ] ];
    };
    testCustomHome = {
      expr = with custom.systemd.services.ppa-session-dashboard; [ environment.HOME serviceConfig.WorkingDirectory unitConfig.RequiresMountsFor ];
      expected = [ "/srv/pa-user" "/srv/pa-user" [ "/srv/pa-user" ] ];
    };
    testSpacedHome = {
      expr = builtins.all (text: lib.hasInfix text (dashboardUnit spacedHome)) [
        ''RequiresMountsFor="/srv/PA 100%%/alice"'' "WorkingDirectory=/srv/PA 100%%/alice" "HOME=/srv/PA 100%%/alice"
      ];
      expected = true;
    };
    testForeground = { expr = service.serviceConfig.ExecStart; expected = command 8787; };
    testBootTarget = { expr = service.wantedBy; expected = [ "multi-user.target" ]; };
    testNoUserService = { expr = enabled.systemd.user.services ? ppa-session-dashboard; expected = false; };
    testBoundedRestart = {
      expr = with service; [ serviceConfig.Restart serviceConfig.RestartSec startLimitIntervalSec startLimitBurst ];
      expected = [ "on-failure" 5 60 5 ];
    };
    testDirectShutdown = {
      expr = with service.serviceConfig; [ Type KillSignal KillMode TimeoutStopSec ];
      expected = [ "simple" "SIGTERM" "control-group" 30 ];
    };
    testJournal = { expr = with service.serviceConfig; [ StandardOutput StandardError UMask ]; expected = [ "journal" "journal" "0077" ]; };
    testGeneratedUnit = {
      expr = builtins.all (text: lib.hasInfix (builtins.unsafeDiscardStringContext text) unit) [
        "ExecStart=${command 8787}" "User=alice" "HOME=/home/alice" "WorkingDirectory=/home/alice"
        "RequiresMountsFor=/home/alice" "Restart=on-failure" "KillSignal=SIGTERM"
      ];
      expected = true;
    };
    testNoLifecycleCouplingOrOtherListener = {
      expr = builtins.any (text: lib.hasInfix text unit) [
        "pa-server.service" "graphical-session.target" "network-online.target" "ExecStartPre=" "ExecStop=" "PIDFile="
        "--host" "--cors" "--background" "--force" "0.0.0.0"
      ] || lib.hasInfix "ppa-session-dashboard.service" (apiUnit both);
      expected = false;
    };
  };
  results = lib.runTests cases;
  generatedUnit = pkgs.writeText "ppa-session-dashboard.service" unit;
in
if results != [] then throw "PPA session dashboard module contract failures: ${builtins.toJSON results}"
else pkgs.runCommand "ppa-session-dashboard-module-contract" {
  passthru.testNames = builtins.attrNames cases;
} ''
  mkdir -p "$out"
  cp ${generatedUnit} "$out/ppa-session-dashboard.service"
  printf '%s\n' '${toString (builtins.length (builtins.attrNames cases))} evaluation contracts passed (${system}); no service activated.' > "$out/result"
''
