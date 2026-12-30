import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** A real loader input without overrides, so unrelated tests retain native defaults. */
export function writeRogueOne(root: string, overrides: Record<string, unknown> = {}) {
  const teams = join(root, "teams");
  mkdirSync(teams, { recursive: true });
  writeFileSync(join(teams, "rogue-one.yaml"), JSON.stringify({
    name: "rogue-one", objective: "Follow the user's request. ROLE-466", agents: [],
    default_mode: "rogue-one", deploy_modes: [{ id: "rogue-one" }], ...overrides,
  }));
  return teams;
}
