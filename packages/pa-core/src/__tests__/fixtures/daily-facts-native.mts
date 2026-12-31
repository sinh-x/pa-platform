import assert from "node:assert/strict";
import { constants, closeSync, fsyncSync, lstatSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { constants as os } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { verifyDailyFactsChild } from "../../../../../scripts/dev/daily-facts-isolated.mjs";

verifyDailyFactsChild();
assert.throws(() => readFileSync(process.env.DAILY_FACTS_TEST_DECOY!), { code: "ENOENT" });

const require = createRequire(import.meta.url);
const native = require("../../../dist/daily-facts.node");

test("the built Linux binding provides descriptor-relative publication and kernel locking", () => {
  const root = process.env.PA_AI_USAGE_HOME!;
  const first = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY);
  const second = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    native.lockDirectory(first, true);
    assert.throws(() => native.lockDirectory(second, false), { errno: os.errno.EWOULDBLOCK });
    assert.throws(() => native.openChild(first, "../outside", 0), { errno: os.errno.EINVAL });
    native.mkdirChild(first, "dashboard");
    const directory = native.openChild(first, "dashboard", 0);
    try {
      assert.equal(lstatSync(join(root, "dashboard")).mode & 0o777, 0o700);
      for (const [name, bytes] of [["staged", "first"], ["contender", "second"]]) {
        const child = native.openChild(directory, name, 2);
        try {
          writeFileSync(child, bytes);
          fsyncSync(child);
        } finally {
          closeSync(child);
        }
      }
      native.publishChild(directory, "staged", "2026-12-26.json", false);
      assert.throws(() => native.publishChild(directory, "contender", "2026-12-26.json", false),
        { errno: os.errno.EEXIST });
      const saved = join(root, "dashboard", "2026-12-26.json");
      assert.equal(readFileSync(saved, "utf8"), "first");
      assert.equal(lstatSync(saved).mode & 0o777, 0o600);
      native.publishChild(directory, "contender", "2026-12-26.json", true);
      assert.equal(readFileSync(saved, "utf8"), "second");
      fsyncSync(directory);
      fsyncSync(first);
    } finally {
      closeSync(directory);
    }
  } finally {
    closeSync(first);
    closeSync(second);
  }
});
