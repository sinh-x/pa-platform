import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { userInfo } from "node:os";
import { listRepos } from "../repos.js";
import { confirmOperatorAction } from "./operator.js";
import { validRepoKey } from "./policy.js";
import { Installation } from "./triggers.js";

const unit = "pa-worktree-return";
const marker = "# PA worktree inspection v1\n";
export function timerFiles(binary: string, repos: string[], every: string) {
  if (!repos.length || !repos.every(validRepoKey) || !/^[1-9]\d{0,3}m$/.test(every)
    || !/^\/nix\/store\/[a-z0-9]{32}-[a-zA-Z0-9.+_-]+\/bin\/ppa$/.test(binary)) throw new Error();
  const commands = repos.map(repo => "ExecStart=-" + binary + " worktree-return run --repo " + repo).join("\n");
  return {
    service: marker + "[Service]\nType=oneshot\nUnsetEnvironment=NODE_OPTIONS NODE_PATH BASH_ENV ENV LD_PRELOAD LD_LIBRARY_PATH PA_PLATFORM_HOME PA_PLATFORM_CONFIG PA_PLATFORM_DATA PA_AI_USAGE_HOME PA_REGISTRY_DB TREEHOUSE_ROOT XDG_CONFIG_HOME\n" + commands + "\n",
    timer: marker + "[Timer]\nOnStartupSec=" + every + "\nOnUnitInactiveSec=" + every + "\n[Install]\nWantedBy=timers.target\n",
  };
}

export async function changeTimer(action: "install" | "remove", every: string) {
  const {homedir, uid} = userInfo();
  const dir = join(homedir, ".config/systemd/user");
  const files = action === "install" ? timerFiles(Installation.command().binary, listRepos().map(r => r.name), every) : undefined;
  if (!await confirmOperatorAction(files ? "Schedule inspections for currently registered repositories every " + every + "."
    : "Stop and remove the PA inspection timer. Existing inspections may finish.", action)) return false;
  const systemctl = ["/run/current-system/sw/bin/systemctl", "/usr/bin/systemctl"].find(path => lstatSync(path, {throwIfNoEntry:false}));
  if (!systemctl) throw new Error();
  const control = (...args: string[]) => execFileSync(systemctl, ["--user", ...args], {
    env: {HOME: homedir, XDG_RUNTIME_DIR: "/run/user/" + uid}, stdio: "ignore", timeout: 10000,
  });
  if (files) mkdirSync(dir, {recursive:true});
  if (realpathSync(dir) !== dir || lstatSync(dir).uid !== uid) throw new Error();
  const names = ["service", "timer"] as const;
  const file = (name: string) => join(dir, unit + "." + name);
  for (const name of names) {
    const stat = lstatSync(file(name), {throwIfNoEntry:false});
    if (files ? stat : !stat?.isFile() || stat.uid !== uid || !readFileSync(file(name), "utf8").startsWith(marker)) throw new Error();
  }
  if (!files) control("disable", "--now", unit + ".timer");
  for (const name of names) {
    if (files) writeFileSync(file(name), files[name], {flag:"wx", mode:0o600});
    else unlinkSync(file(name));
  }
  control("daemon-reload");
  if (files) control("enable", "--now", unit + ".timer");
  return true;
}
