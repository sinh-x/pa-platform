import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { installationOwner, type HookBinding, type ReleaseLease } from "../tracked-hooks/release.js";

export function fixtureOwner(directory: string) {
  const root = join(directory, "fixture-release");
  mkdirSync(join(root, "hooks/shared/tool-check"), { recursive: true });
  const pins: Record<string, string> = {};
  const pin = (name: string, bytes: Buffer) => {
    writeFileSync(join(root, name), bytes);
    pins[name] = createHash("sha256").update(bytes).digest("hex");
  };
  pin("hooks/default-selection.json", readFileSync(new URL("../../../../tests/fixtures/pap-463/hooks/default-selection.json", import.meta.url)));
  for (const name of ["index", "patch", "paths", "rules", "shell"]) {
    pin("hooks/shared/tool-check/" + name + ".mjs", Buffer.from("throw Error('unexpected import')"));
  }
  const acquire = () => ({ root, pins, generation: "fixture", unavailable: new Set<string>(), eligible: () => true, dispose() {} });
  const held = new Map<string, { binding: HookBinding; lease: ReleaseLease }>();
  const owner = installationOwner({
    acquire,
    offer(id, _, binding) {
      if (held.has(id)) throw Error();
      held.set(id, { binding, lease: acquire() });
    },
    claim(id) {
      const ref = held.get(id);
      held.delete(id);
      return ref;
    },
    cancel(id) { held.delete(id); },
  });
  return Object.assign(acquire, owner);
}
