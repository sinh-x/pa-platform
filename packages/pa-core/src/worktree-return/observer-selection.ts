import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { userInfo } from "node:os";
import { basename, join } from "node:path";
import { authenticatePrimaryRepository } from "./checkout.js";
import { assertControlledGitConfigTree, gitReader } from "./read-env.js";
import type { ObserverInputs } from "./observer-protocol.js";

// Replaced in the shared installed module, never supplied by a caller.
const executable: string = "@PA_OBSERVER@";
const gitDirectory: string = "@PA_OBSERVER_GIT@";
const protocol: string = "@PA_OBSERVER_PROTOCOL@";

function immutable(path: string): void {
  if (!/^\/nix\/store\/[a-z0-9]{32}-[^/]+\//.test(path) || realpathSync.native(path) !== path) throw new Error();
  for (let part = path; part !== "/nix/store"; part = join(part, "..")) {
    const stat = lstatSync(part);
    if (stat.uid !== 0 || (stat.mode & 0o222)) throw new Error();
  }
}

export function packagedObserver(repo: string): ObserverInputs {
  if (protocol !== "pa-treehouse-observation/v1") throw new Error();
  immutable(executable);
  immutable(gitDirectory);
  immutable(realpathSync.native(join(gitDirectory, "git")));
  const home = userInfo().homedir;
  if (process.env.HOME !== home || (process.env.XDG_CONFIG_HOME && process.env.XDG_CONFIG_HOME !== join(home, ".config"))) throw new Error();
  // Do not override a possible configured root with a guessed default.
  const root = process.env.TREEHOUSE_ROOT || home;
  if (!process.env.TREEHOUSE_ROOT) {
    for (const file of [join(home, ".config/treehouse/config.toml"), join(repo, "treehouse.toml")]) {
      if (lstatSync(file, { throwIfNoEntry: false })) throw new Error();
    }
  }
  const git = gitReader({ PATH: gitDirectory });
  const primary = authenticatePrimaryRepository(git, repo);
  assertControlledGitConfigTree(git, primary.commonDir);
  const remotes = git(["remote"], repo).toString().split("\n");
  const origin = remotes.includes("origin") ? git(["remote", "get-url", "origin"], repo).toString().trim() : repo;
  if (!origin) throw new Error();
  const suffix = createHash("sha256").update(origin).digest("hex").slice(0, 6);
  return { repo, root, home, pool: join(root, ".treehouse", basename(repo) + "-" + suffix),
    executable, gitDirectory, sha256: "@PA_OBSERVER_DIGEST@", sourceVersion: "@PA_OBSERVER_VERSION@" };
}
