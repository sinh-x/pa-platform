import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const same = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

/** This is an observation against reviewed bytes, not selection or approval.
 * Do not interpret unknown new paths or settings as an omitted skill. */
export function checkCapabilityConfig(pin, revision, git) {
  if (revision !== pin.revision || !/^[a-f0-9]{40}$/.test(revision)) throw new Error("PAPC revision differs from the reviewed capability pin");
  const list = (tree, re) => git("ls-tree", "--name-only", `${revision}:${tree}`).toString().split("\n").filter(x => re.test(x));
  if (!same(list("teams", /\.ya?ml$/), Object.keys(pin.teams).map(name => `${name}.yaml`))) throw new Error("PAPC team inventory changed");
  if (!same(list("skills/global", /./), Object.keys(pin.globalSkills))) throw new Error("PAPC global skill inventory changed");
  for (const [team, entry] of Object.entries(pin.teams)) {
    const data = git("show", `${revision}:teams/${team}.yaml`);
    if (sha(data) !== entry.sha256) throw new Error(`PAPC team selection changed: ${team}. Reconcile all modes, profiles, guides and skills before repinning.`);
  }
  for (const [skill, entry] of Object.entries(pin.globalSkills)) {
    if (sha(git("show", `${revision}:skills/global/${skill}/SKILL.md`)) !== entry.sha256) throw new Error(`PAPC skill definition changed: ${skill}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , path, revision, ...extra] = process.argv;
  try {
    if (!path || !revision || extra.length) throw new Error("Use: node scripts/dev/check-pa-capability-config.mjs <PAPC-checkout> <exact-commit>");
    const pin = JSON.parse(readFileSync(new URL("../../docs/pa-capability-config.json", import.meta.url), "utf8"));
    checkCapabilityConfig(pin, revision, (...args) => execFileSync("git", ["--no-optional-locks", "-C", path, ...args], { stdio: ["ignore", "pipe", "ignore"], maxBuffer: 256 * 1024 }));
    console.log(`PAPC capability pin matches ${revision}. This checks configuration bytes, not runtime exposure.`);
  } catch (error) {
    console.error(`PAPC capability pin not verified. ${error.message}`);
    process.exitCode = 1;
  }
}
