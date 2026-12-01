# Standalone, opt-in boot service for the existing loopback dashboard.
{ self }:
{ config, lib, pkgs, ... }:
let
  cfg = config.services.ppa-session-dashboard;
  api = config.services.pa-server or {};
  userName = if cfg.user == null then "" else cfg.user;
  account = config.users.users.${userName} or null;
  home = if account == null then "/var/empty" else account.home;
  homeParts = lib.filter (part: part != "" && part != ".") (lib.splitString "/" home);
  # Systemd expands percent specifiers in paths and environment assignments.
  unitHome = lib.replaceStrings [ "%" ] [ "%%" ] home;
  mountHome = if builtins.match ''[^[:space:]"'\\]+'' unitHome != null then unitHome
    else ''"${lib.escape [ "\\" "\"" ] unitHome}"'';
in
{
  options.services.ppa-session-dashboard = {
    enable = lib.mkEnableOption "the read-only loopback PPA session dashboard at boot";

    package = lib.mkOption {
      type = lib.types.package;
      default = self.packages.${pkgs.stdenv.hostPlatform.system}.pa-platform;
      defaultText = lib.literalExpression "pa-platform.packages.\${pkgs.stdenv.hostPlatform.system}.pa-platform";
      description = "PA package providing bin/ppa with the foreground sessions dashboard command.";
    };

    user = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = null;
      example = "alice";
      description = ''
        Existing unprivileged account declared in users.users. Required when
        enabled; the module does not create accounts. Choose the account that
        owns the intended PA evidence and whose home is available without login.
      '';
    };

    port = lib.mkOption {
      type = lib.types.ints.between 1024 65535;
      default = 8787;
      example = 18787;
      description = "Unprivileged local TCP port. The dashboard only binds to 127.0.0.1.";
    };
  };

  config = lib.mkIf cfg.enable {
    assertions = [
      {
        # Do not pass a numeric User= (systemd interprets it as a UID).
        assertion = userName != "" && userName != "root" && builtins.match "[0-9]+" userName == null
          && account != null && account.name == userName && account.uid != 0;
        message = "services.ppa-session-dashboard.user must name an existing non-root account declared in users.users.";
      }
      {
        assertion = lib.hasPrefix "/" home && homeParts != [] && homeParts != [ "var" "empty" ]
          && !(lib.elem ".." homeParts) && builtins.match "[^[:cntrl:]]+" home != null;
        message = "services.ppa-session-dashboard.user must have a usable absolute users.users.<name>.home (not / or /var/empty).";
      }
      {
        assertion = !(api.enable or false) || cfg.port != api.port;
        message = "services.ppa-session-dashboard.port and services.pa-server.port must differ when both services are enabled.";
      }
    ];

    systemd.services.ppa-session-dashboard = {
      description = "PPA session dashboard (loopback)";
      wantedBy = [ "multi-user.target" ];
      unitConfig.RequiresMountsFor = [ mountHome ];
      startLimitIntervalSec = 60;
      startLimitBurst = 5;
      environment.HOME = unitHome;
      serviceConfig = {
        Type = "simple";
        User = userName;
        WorkingDirectory = unitHome;
        ExecStart = "${cfg.package}/bin/ppa sessions dashboard --port ${toString cfg.port}";
        Restart = "on-failure";
        RestartSec = 5;
        KillSignal = "SIGTERM";
        KillMode = "control-group";
        TimeoutStopSec = 30;
        UMask = "0077";
        StandardOutput = "journal";
        StandardError = "journal";
      };
    };
  };
}
