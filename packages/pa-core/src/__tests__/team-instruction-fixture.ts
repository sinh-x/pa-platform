import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const identityPath = "docs/identity.md";

// Replace a valid U+FFFD with an invalid byte that a lossy reader would
// silently decode to exactly the original text.
export function damagePrimer(text: string): Buffer {
  const bytes = Buffer.from(text);
  const at = bytes.indexOf("\uFFFD");
  assert.ok(at >= 0);
  const damaged = Buffer.concat([bytes.subarray(0, at), Buffer.of(0xff), bytes.subarray(at + 3)]);
  assert.equal(damaged.toString("utf8"), text);
  return damaged;
}

export const identityBody = "RULE-469-FIRST\nGIT_PAGER=cat git status --short\npa status\n<runtime-adapter> ticket show {{TICKET_ID}}\nRULE-469-LAST";

export function markerTeam(agents: "omitted" | "empty" | "selected" = "selected") {
  return {
    name: "markers", description: "DESCRIPTION-469", objective: "FALLBACK-469",
    default_mode: "a", global_docs: ["docs/guide.md"],
    agents: agents === "omitted" ? undefined : agents === "empty" ? [] : [
      { name: "chosen", role: "ROLE-469", instruction: "docs/role.md" },
      { name: "inactive", role: "INACTIVE-469", instruction: "docs/missing.md" },
    ],
    deploy_modes: ["a", "b"].map(id => ({
      id, label: id, objective: `OBJECTIVE-469-${id}`, agents: agents === "selected" ? ["chosen"] : undefined,
    })),
  };
}

export function writeMarkers(root: string, configured = true) {
  mkdirSync(join(root, "teams"), { recursive: true });
  mkdirSync(join(root, "docs"), { recursive: true });
  writeFileSync(join(root, identityPath), identityBody);
  writeFileSync(join(root, "docs/guide.md"), "GUIDE-469");
  writeFileSync(join(root, "docs/role.md"), "SELECTED-469");
  writeFileSync(join(root, "teams/markers.yaml"), JSON.stringify({
    ...markerTeam(), instruction: configured ? identityPath : undefined,
  }));
}

export function checkSelection(text: string, mode: string, selected: boolean) {
  for (const marker of [`OBJECTIVE-469-${mode}`, "GUIDE-469"]) assert.equal(text.split(marker).length, 2, marker);
  assert.doesNotMatch(text, /INACTIVE-469|FALLBACK-469/);
  assert.ok(!text.includes(mode === "a" ? "OBJECTIVE-469-b" : "OBJECTIVE-469-a"));
  assert.equal(text.split("SELECTED-469").length, selected ? 2 : 1);
}

export function checkIdentity(text: string, cli: string) {
  const expected = `RULE-469-FIRST\nGIT_PAGER=cat git status --short\n${cli} status\n${cli} ticket show PAP-469\nRULE-469-LAST`;
  assert.equal(text.split("RULE-469-FIRST").length - 1, 1, `${cli} team instruction`);
  assert.ok(text.includes(expected), expected);
  for (const marker of ["SELECTED-469", "GUIDE-469"]) {
    if (text.includes(marker)) assert.ok(text.indexOf(expected) < text.indexOf(marker));
  }
}

export function checkSavedPrimer(text: string, mode: string, cli: string) {
  checkSelection(text, mode, true);
  for (const marker of ["Team: markers", `Mode: ${mode}`, "TASK-469", "## Launch facts", "PAP-469"]) assert.ok(text.includes(marker), marker);
  assert.equal(text.split("DESCRIPTION-469").length, 2);
  assert.ok(text.indexOf("DESCRIPTION-469") < text.indexOf("RULE-469-FIRST"));
  checkIdentity(text, cli);
}

/** Exercise the real adapter entry with separate public streams and no dispatch. */
export async function checkFieldFailures(root: string, run: (argv: string[], io: { stdout(line: string): void; stderr(line: string): void }) => Promise<number>) {
  mkdirSync(join(root, "teams"), { recursive: true });
  writeFileSync(join(root, "teams/alpha.yaml"), "name: alpha\ninstruction: null");
  const selected = join(root, "teams/zeta.yaml");
  for (const instruction of [null, " ", 42, "/etc/x.md", "docs/team.md", "docs/secret.md", "Reason: private\x1b", "x".repeat(2000), "x".repeat(2001)]) {
    writeFileSync(selected, JSON.stringify({ name: "sample", objective: "Fixture", agents: [], instruction }));
    const errors: string[] = [];
    assert.equal(await run(["--team", "sample", "--dry-run"], { stdout: assert.fail, stderr: line => errors.push(line) }), 1);
    assert.equal(errors.length, 1);
    const message = errors[0]!;
    assert.match(message, /Team sample, instruction/);
    if (instruction === "docs/team.md") assert.match(message, /docs\/team.md.*missing/);
    assert.doesNotMatch(message, /alpha|secret|private|etc\/x|\x1b|not in the PA configuration|x{10}/);
    assert.ok(message.length <= 2000);
    for (const field of ["Condition", "Source", "Reason", "Correction", "Resume Action"]) assert.equal(message.split(field + ":").length, 2);
  }
  const unknown: string[] = [];
  assert.equal(await run(["--team", "unknown", "--dry-run"], { stdout: assert.fail, stderr: line => unknown.push(line) }), 1);
  assert.doesNotMatch(unknown.join(" "), /Team (alpha|sample), instruction/);
}
