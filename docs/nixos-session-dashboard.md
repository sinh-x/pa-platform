# NixOS PPA session dashboard service

PAP-372 provides an **opt-in system service** for the local PPA dashboard. Installing the package or importing the module alone does not
start it. The [PA Agent API](nixos-pa-server.md) is separate: existing API-only
configurations, including `nixosModules.default`, do not start a dashboard.

The dashboard serves `http://127.0.0.1:8787/` by default. The Agent API separately
uses `http://127.0.0.1:9848/api/health` by default. The dashboard is not an API
route. Other local processes can read the dashboard; loopback and the existing
browser request guards do not authenticate local users. Do not proxy, forward or
publish this listener or enable it on a shared host whose users are not trusted.
Opening or refreshing Worktrees can update the selected repository's existing
Treehouse pool metadata as the service account.

Opening or refreshing **Daily Facts** at `/daily-facts` asks the packaged PA CLI to
save a fresh summary for today in Vietnam (UTC+07), even after an empty result.
PA gathers missing dates and finalizes early observations on the first visit
after midnight. Completed past days are reused. Tabs and ticket filters use the
same observation. Only the CLI writes to `statistics/daily-facts/dashboard/`
under the configured AI usage directory.

The dashboard can show the previous observation while PA holds the writer
lock, provided access still permits it. Check the observation time. A missing
day can be collected again on the next visit. If finalizing a past day fails
and its early summary is unchanged, reopening it on the same listener shows
**Retry**. Choose that button to try finalization again.

If a save is uncertain, use **Check status** or run
`pa facts status --date YYYY-MM-DD --json` as the dashboard account. This
only reads the current state. Ask the PA operator to confirm that the earlier
process ended before trying another save.

The command runs as the dashboard service account. Keep its configured data roots private. Starting the service alone triggers no collection.

## Consumer configuration

Use a locked `pa-platform` flake input. In the consumer flake's
`outputs = { nixpkgs, pa-platform, ... }: { ... };`, for example:

```nix
nixosConfigurations.my-host = nixpkgs.lib.nixosSystem {
  system = "x86_64-linux"; # aarch64-linux is also exposed
  modules = [
    ./configuration.nix
    pa-platform.nixosModules.pa-server
    pa-platform.nixosModules.ppa-session-dashboard
    {
      # alice must already be declared in users.users.
      services.pa-server = {
        enable = true;
        user = "alice";
      };
      services.ppa-session-dashboard = {
        enable = true;
        user = "alice";
        # port = 18787; # optional: http://127.0.0.1:18787/
      };
    }
  ];
};
```

For the dashboard alone, leave out the API module import and `services.pa-server`
block. For both services, choose different ports. Enabling both with the same
port is a NixOS configuration error; other processes occupying a port can only
be detected at runtime. After applying the enabled configuration under host
operator authority, `multi-user.target` starts the dashboard on subsequent boots
without login. Neither a global `ppa` install nor an overlay is required.

| Option under `services.ppa-session-dashboard` | Default | Contract |
| --- | --- | --- |
| `enable` | `false` | Adds `ppa-session-dashboard.service` at boot when enabled. |
| `user` | `null` | Required when enabled. The actual non-root account name declared in `users.users`; numeric names and UID zero are rejected. No account is created. |
| `port` | `8787` | Integer from 1024 to 65535; the address is always `127.0.0.1`. |
| `package` | `pa-platform.packages.<system>.pa-platform` | A compatible override must provide `bin/ppa` with `sessions dashboard --port`. |

Systemd runs `<package>/bin/ppa sessions dashboard --port <port>` directly in
the foreground, with no login shell. This service's default port does not change
the [manual command](local-session-dashboard.md): it still needs an explicit
`--port` to listen.

## Boot availability, PA evidence and optional HerdR mapping

Choose the account that owns the intended PA evidence. Its declared home supplies
`HOME` and `WorkingDirectory`. Systemd requests and waits for the required home
mounts; the directory must exist and be accessible at boot. A home unlocked only
at login cannot meet the no-login requirement. The module does not create the
home or provision, copy, migrate or change ownership of PA data or credentials.

Opening the page verifies the listener, not that it is reading the intended data.
The initial page load and **Refresh capture** read the selected evidence on
request. With the default [path resolver](../packages/pa-core/src/paths.ts), the
registry is `~/Documents/ai-usage/deployments/registry.db`, launch evidence is in
`~/Documents/ai-usage/deployments/<deployment-id>/`, and PA configuration defaults
to `~/.config/sinh-x/pa-platform`. A missing or unreadable selected registry is
unavailable; it is not initialized or treated as an empty registry.

The system service does not inherit an interactive shell's environment, PATH or
login session. Match any existing path overrides in the host configuration. For
example, if both the intended registry and launch evidence live outside the
home:

```nix
systemd.services.ppa-session-dashboard.environment = {
  PA_AI_USAGE_HOME = "/srv/pa/ai-usage";
  # Set only if not <PA_AI_USAGE_HOME>/deployments/registry.db:
  PA_REGISTRY_DB = "/srv/pa/registry/registry.db";
  PA_PLATFORM_CONFIG = "/srv/pa/config";
};
```

`PA_REGISTRY_DB` selects only the database, not launch evidence;
`PA_AI_USAGE_HOME` selects the usage root. If the operator uses a non-default
runtime data root, `PA_PLATFORM_DATA` is the existing setting (default
`~/.local/share/pa-platform`), not a substitute for either path above. Ensure
non-home evidence mounts are ready and readable when capture is needed. Do not
put credential values in the systemd environment or Nix store. To check path
selection, filter a refresh to an exact known deployment and compare its
**verified-open** state with `ppa sessions --json --deployment <ID>` as the same
account, using matching paths and filters. An empty result is not parity.

HerdR location is optional. If the host already has a compatible HerdR package
(for example, `herdrPackage` in the host module's scope), add
`systemd.services.ppa-session-dashboard.path = [ herdrPackage ];`. The service
must be able to discover the same account's live sockets via
`herdr session list --json` and use the supported read protocol. If that HerdR
installation needs explicit environment to discover its existing socket namespace
(for example, an operator-verified `XDG_RUNTIME_DIR`), set it on this unit only.
The module does not start HerdR, create sockets or runtime directories, or rely on
a login session. When HerdR is missing, incompatible or inaccessible, location
remains unknown/incomplete; verified inventory can still be shown. Refresh after
the intended environment's sockets are available.

## Inspect and recover

On an authorized installation, use the configured dashboard port:

```sh
systemctl status ppa-session-dashboard.service
journalctl -b -u ppa-session-dashboard.service
curl --fail http://127.0.0.1:8787/
# If the Agent API is enabled, check it separately:
curl --fail http://127.0.0.1:9848/api/health
```

The dashboard is supervised, not HTTP-readiness gated: systemd retries failures
after five seconds, with at most five starts within sixty seconds. It logs to the
journal and handles stop via SIGTERM. A port conflict does not take over the
existing socket or select a new URL. Verify its owner, then choose a free port or
coordinate with that owner. If systemd rate-limits starts, an authorized operator
can reset the dashboard's failed state and restart it **after** correcting the
cause. Use the system unit, not `systemctl --user` or the Agent API lifecycle CLI.
Neither unit starts, stops or restarts the other; no displayed session is a
control target.

To roll back under separate host authority, set
`services.ppa-session-dashboard.enable = false` and apply the NixOS configuration,
or restore the prior consumer configuration and pin. Confirm the dashboard
listener is gone and any separately enabled API is still healthy. Disabling the
module does not delete PA data. Editing the configuration alone does not stop an
active unit. Do not remove PID files, reset the registry or stop unrelated
processes to recover a dashboard.

## Verify without activating a host

```sh
nix eval --no-write-lock-file .#checks.x86_64-linux.ppa-session-dashboard-module.drvPath
nix eval --no-write-lock-file .#checks.aarch64-linux.ppa-session-dashboard-module.drvPath
nix build --no-link --print-build-logs .#checks.x86_64-linux.ppa-session-dashboard-module
```

These checks evaluate and render unit contracts without running the real package.
Pre-login boot, same-process post-login capture, compatible HerdR mapping and
human acceptance are separate qualifications.
